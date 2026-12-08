/**
 * PHONE VERIFICATION BY VOICE CALL (owner, 2026-11-14: "do the phone
 * verification using Bolna").
 *
 * Firebase Phone Number Verification does not work on Indian carriers, so
 * testers registered by TYPING a number (ALLOW_DEV_PHONE_VERIFY) — no proof
 * at all. This proves the number instead: our Bolna caller rings it and
 * reads a 6-digit code; the user types the code back into the app.
 *
 *   start(uid, phone)        → place the call (rate-limited)
 *   check(uid, phone, code)  → true once, for the right code, in time
 *
 * SECURITY — the code must reach ONLY the phone that is called:
 *  - It is never stored in clear: an HMAC of it (keyed by JWT_SECRET).
 *  - It is never written where the requesting account can see it. This
 *    deliberately does NOT go through agents/agentCall.start(), which keeps
 *    the task text in the user's call history and pushes the outcome —
 *    a requester could otherwise ask for a call to SOMEONE ELSE's number
 *    and read that person's code from their own history.
 *  - 6 digits, 10 minutes, 5 wrong tries and the code is dead; a new call
 *    replaces any earlier code.
 *  - Calls are rate-limited per account, per number and per day overall,
 *    so the feature cannot be used to ring strangers repeatedly.
 */
const crypto = require("crypto");
const { query, one, run } = require("../db");

const TTL_MS = 10 * 60 * 1000;
const MAX_TRIES = 5;
const LIMITS = {
  // 3 an hour: room for WhatsApp, its SMS backup and one more try.
  perUserHour: 3,
  perUserDay: 5,
  perPhoneDay: 3,
  globalDay: Number(process.env.CALL_CODE_DAILY_LIMIT || 300),
  // WhatsApp codes cost about Rs 0.12 each: a much higher whole-server cap.
  globalDayWhatsapp: Number(process.env.WHATSAPP_CODE_DAILY_LIMIT || 20000),
  // SMS through an Indian provider: about Rs 0.2 to 0.3 each.
  globalDaySms: Number(process.env.SMS_CODE_DAILY_LIMIT || 5000),
};
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

let migrated = null;
function migrate() {
  if (!migrated) {
    migrated = run(`
      CREATE TABLE IF NOT EXISTS phone_call_codes (
        id          BIGSERIAL PRIMARY KEY,
        user_id     INTEGER NOT NULL,
        phone       TEXT NOT NULL,
        code_hash   TEXT NOT NULL,
        tries       INTEGER NOT NULL DEFAULT 0,
        exec_id     TEXT NOT NULL DEFAULT '',
        created_at  BIGINT NOT NULL,
        expires_at  BIGINT NOT NULL,
        used_at     BIGINT NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_call_codes_user ON phone_call_codes(user_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_call_codes_phone ON phone_call_codes(phone, created_at);
      -- How the code travelled (2026-12-03): 'call' (Bolna), 'whatsapp' or 'sms'.
      ALTER TABLE phone_call_codes ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT 'call';
      CREATE INDEX IF NOT EXISTS idx_call_codes_channel ON phone_call_codes(channel, created_at);
    `).catch((e) => {
      console.error("call-code migration failed:", e.message);
      migrated = null;
    });
  }
  return migrated;
}

function bolnaCfg() {
  return {
    key: process.env.BOLNA_API_KEY || "",
    from: process.env.BOLNA_FROM_NUMBER || "",
    agent: process.env.BOLNA_AGENT_ID || "",
  };
}

/**
 * HOW THE CODE TRAVELS (owner, 2026-12-03: "we don't need a voice-based
 * OTP"). WhatsApp first: an authentication template through Meta's Cloud
 * API costs about Rs 0.12 a code, arrives at any hour and fills itself in
 * on Android. SMS (owner, 2026-12-04: "an Indian SMS provider backup")
 * through MSG91, about Rs 0.2 to 0.3 a code, for numbers not on WhatsApp:
 * used by itself when a WhatsApp send fails, or when the person asks for
 * it. The voice call is kept only for a server with neither set up
 * (PHONE_VERIFY_CALL=on keeps it alongside; =off never calls).
 *
 * WhatsApp env: WHATSAPP_TOKEN (a system-user token), WHATSAPP_PHONE_NUMBER_ID,
 * WHATSAPP_OTP_TEMPLATE (an approved AUTHENTICATION template, default
 * "myassistant_otp"), WHATSAPP_OTP_LANG (default "en").
 */
function waCfg() {
  return {
    token: process.env.WHATSAPP_TOKEN || "",
    numberId: process.env.WHATSAPP_PHONE_NUMBER_ID || "",
    template: process.env.WHATSAPP_OTP_TEMPLATE || "myassistant_otp",
    lang: process.env.WHATSAPP_OTP_LANG || "en",
  };
}
function whatsappReady() {
  const c = waCfg();
  return Boolean(c.token && c.numberId && process.env.JWT_SECRET);
}
function smsCfg() {
  return {
    key: process.env.MSG91_AUTH_KEY || "",
    template: process.env.MSG91_OTP_TEMPLATE_ID || "",
    variable: process.env.MSG91_OTP_VAR || "otp",
  };
}
function smsReady() {
  const c = smsCfg();
  return Boolean(c.key && c.template && process.env.JWT_SECRET);
}
function callReady() {
  const c = bolnaCfg();
  const wanted = String(process.env.PHONE_VERIFY_CALL || "auto").toLowerCase();
  if (wanted === "off") return false;
  if (wanted !== "on" && (whatsappReady() || smsReady())) return false;
  return Boolean(c.key && c.from && c.agent && process.env.JWT_SECRET);
}

/** Every way a code can be sent here, best first: WhatsApp, SMS, call. */
function channels() {
  return [whatsappReady() && "whatsapp", smsReady() && "sms", callReady() && "call"].filter(Boolean);
}

/** The first choice: "whatsapp", "sms", "call", or "" when none is set up. */
function channel() {
  return channels()[0] || "";
}

/** Offered only when a channel is set up — the app asks /phone/methods. */
function configured() {
  return Boolean(channel());
}

const pepper = () => String(process.env.JWT_SECRET || "");
const hashCode = (code, phone) =>
  crypto.createHmac("sha256", pepper()).update(`call-code:${phone}:${code}`).digest("hex");

function newCode() {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
}

/** "4 8 2, 9 1 3" — two groups of three, digits apart, for a voice to read. */
function spoken(code) {
  const d = code.split("");
  return `${d.slice(0, 3).join(" ")}, ${d.slice(3).join(" ")}`;
}

/** What the caller is told to say. Exported for the tests. */
function taskFor(code) {
  const s = spoken(code);
  return (
    `Read out their MyAssistant verification code. Say: "Your MyAssistant verification code is ${s}." ` +
    `Then say it once more, slowly: "${s}." ` +
    "Say each digit clearly and separately. If they ask, repeat the code one more time. " +
    "Do not ask them to tell you the code, do not ask anything else, and say a short goodbye after the second reading. " +
    "This is an automatic call they asked for in the MyAssistant app."
  );
}

/** Indian numbers only for now: the caller ID is Indian (+91). */
function callable(phone) {
  return /^\+91[6-9]\d{9}$/.test(String(phone || ""));
}

class CallCodeError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

async function countSince(where, params) {
  const r = await one(`SELECT COUNT(*)::int AS n FROM phone_call_codes WHERE ${where}`, params);
  return r?.n || 0;
}

/** Places the Bolna call. Injectable for tests. */
async function placeBolnaCall({ to, code, userName, honorific }) {
  const c = bolnaCfg();
  const cac = require("../agents/callAgentConfig");
  const r = await fetch("https://api.bolna.ai/call", {
    method: "POST",
    headers: { Authorization: `Bearer ${c.key}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({
      agent_id: c.agent,
      recipient_phone_number: to,
      from_phone_number: c.from,
      user_data: {
        task: taskFor(code),
        mode: "self",
        contact_name: userName,
        user_name: userName,
        honorific,
        tone: "clear, friendly and brief",
        persona: cac.persona("woman"),
        gender_rules: cac.genderRules("woman", userName),
        language: "English",
        call_ref: "verify",
        user_phone: "",
      },
      // The user is waiting on the screen for this call: never postpone it
      // to calling hours.
      bypass_call_guardrails: true,
    }),
  });
  if (!r.ok) {
    const body = await r.text().catch(() => "");
    throw new Error(`bolna ${r.status}: ${body.slice(0, 160)}`);
  }
  const j = await r.json().catch(() => ({}));
  return String(j.execution_id || "");
}

let dial = placeBolnaCall;

/**
 * Sends [phone] a fresh code. [via] asks for one channel ("whatsapp",
 * "sms", "call"); without it the best one set up is used. A WhatsApp send
 * that fails (most often: the number is not on WhatsApp) falls back to SMS
 * by itself when SMS is set up. Throws CallCodeError with a message the app
 * can show. Returns {expiresAt, channel}.
 */
async function start(uid, phone, { now = Date.now(), via: asked } = {}) {
  await migrate();
  const ready = channels();
  if (!ready.length) throw new CallCodeError("Phone verification is currently unavailable.", 503);
  if (asked && !ready.includes(asked)) throw new CallCodeError("That way of sending the code is not available.", 400);
  if (!callable(phone)) throw new CallCodeError("Please enter an Indian mobile number (+91).");
  const first = asked || ready[0];
  const what = first === "call" ? "calls" : "codes";

  if ((await countSince("user_id = $1 AND created_at > $2", [uid, now - HOUR])) >= LIMITS.perUserHour ||
      (await countSince("user_id = $1 AND created_at > $2", [uid, now - DAY])) >= LIMITS.perUserDay) {
    throw new CallCodeError(`Too many ${what} have been requested. Please try again later.`, 429);
  }
  if ((await countSince("phone = $1 AND created_at > $2", [phone, now - DAY])) >= LIMITS.perPhoneDay) {
    throw new CallCodeError(`This number has received too many ${what} today. Please try again tomorrow.`, 429);
  }

  const u = await one("SELECT name, gender FROM users WHERE id = $1", [uid]).catch(() => null);
  const userName = String(u?.name || "").trim().split(/\s+/)[0] || "there";
  const honorific = u?.gender === "female" ? "Ma'am" : u?.gender === "male" ? "Sir" : "there";

  // WhatsApp, then SMS if WhatsApp cannot deliver: one code, one row.
  const order = first === "whatsapp" && ready.includes("sms") && !asked ? ["whatsapp", "sms"] : [first];
  const code = newCode();
  let lastError = null;
  for (const via of order) {
    if ((await countSince("channel = $1 AND created_at > $2", [via, now - DAY])) >= capFor(via)) {
      lastError = new CallCodeError("Phone verification is temporarily at capacity. Please try again later.", 503);
      continue;
    }
    // Count the attempt BEFORE sending, so a failing provider still uses up
    // the allowance (nobody can loop on errors to message a number).
    const row = await one(
      `INSERT INTO phone_call_codes (user_id, phone, code_hash, created_at, expires_at, channel)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [uid, phone, hashCode(code, phone), now, now + TTL_MS, via]
    );
    // Only the newest code counts.
    await run(
      "UPDATE phone_call_codes SET expires_at = LEAST(expires_at, $3) WHERE user_id = $1 AND id <> $2 AND used_at = 0",
      [uid, row.id, now]
    );
    try {
      const exec = via === "whatsapp" ? await sendWhatsApp({ to: phone, code })
        : via === "sms" ? await sendSms({ to: phone, code })
        : await dial({ to: phone, code, userName, honorific });
      await run("UPDATE phone_call_codes SET exec_id = $2 WHERE id = $1", [row.id, String(exec || "")]);
      return { expiresAt: now + TTL_MS, channel: via };
    } catch (e) {
      console.warn(`call-code: ${via} failed for user ${uid}:`, e.message);
      await run("UPDATE phone_call_codes SET expires_at = $2 WHERE id = $1", [row.id, now]);
      lastError = new CallCodeError(via === "whatsapp"
        ? "Unable to send the code on WhatsApp. Please check that this number uses WhatsApp, then try again."
        : via === "sms" ? "Unable to send the code by SMS. Please try again in a minute."
        : "Unable to place the call. Please try again in a minute.", 502);
    }
  }
  throw lastError;
}

function capFor(via) {
  return via === "whatsapp" ? LIMITS.globalDayWhatsapp : via === "sms" ? LIMITS.globalDaySms : LIMITS.globalDay;
}

/**
 * Sends the code by SMS through MSG91's Flow API (an Indian provider: the
 * sender id and the message template are DLT-registered, as Indian rules
 * require). The template's variable carries the code. Injectable for tests.
 *
 * Env: MSG91_AUTH_KEY, MSG91_OTP_TEMPLATE_ID (the Flow template's id),
 * MSG91_OTP_VAR (the template's variable name, default "otp").
 */
async function sendMsg91({ to, code }) {
  const c = smsCfg();
  const r = await fetch("https://control.msg91.com/api/v5/flow", {
    method: "POST",
    headers: { authkey: c.key, "Content-Type": "application/json", accept: "application/json" },
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({
      template_id: c.template,
      short_url: "0",
      recipients: [{ mobiles: String(to).replace(/^\+/, ""), [c.variable]: code }],
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || (j.type && j.type !== "success")) throw new Error(`msg91 ${r.status} ${String(j.message || "").slice(0, 80)}`.trim());
  return String(j.message || j.request_id || "");
}
let sendSms = sendMsg91;
/**
 * Sends the code as a WhatsApp authentication template (Meta Cloud API).
 * The template's body carries the code and its copy-code / one-tap button
 * repeats it, as Meta requires. Injectable for tests.
 */
async function sendWhatsAppCloud({ to, code }) {
  const c = waCfg();
  const r = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(c.numberId)}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${c.token}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: String(to).replace(/^\+/, ""),
      type: "template",
      template: {
        name: c.template,
        language: { code: c.lang },
        components: [
          { type: "body", parameters: [{ type: "text", text: code }] },
          { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: code }] },
        ],
      },
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`whatsapp ${r.status} ${(j.error && j.error.code) || ""}`.trim());
  return (j.messages && j.messages[0] && j.messages[0].id) || "";
}
let sendWhatsApp = sendWhatsAppCloud;

/** True exactly once for the right code on the newest live call. */
async function check(uid, phone, code, { now = Date.now() } = {}) {
  await migrate();
  const c = String(code || "").replace(/\D/g, "");
  if (c.length !== 6) return { ok: false, error: "Please enter the 6-digit code." };
  const row = await one(
    `SELECT * FROM phone_call_codes
      WHERE user_id = $1 AND phone = $2 AND used_at = 0 AND expires_at > $3
      ORDER BY id DESC LIMIT 1`,
    [uid, phone, now]
  );
  if (!row) return { ok: false, error: "This code has expired. Please request a new code." };
  // The try is CLAIMED before the code is compared (2026-11-25): reading
  // `tries`, comparing, then adding one let a burst of parallel guesses all
  // see "tries < 5" and turned five guesses into as many as the burst held.
  const claim = await one(
    "UPDATE phone_call_codes SET tries = tries + 1 WHERE id = $1 AND tries < $2 RETURNING tries",
    [row.id, MAX_TRIES]
  );
  if (!claim) return { ok: false, error: "Too many incorrect codes have been entered. Please request a new code." };
  const want = Buffer.from(row.code_hash, "hex");
  const got = Buffer.from(hashCode(c, phone), "hex");
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) {
    const left = MAX_TRIES - Number(claim.tries);
    return { ok: false, error: left > 0 ? `The code is incorrect. ${left} ${left === 1 ? "attempt" : "attempts"} remaining.` : "Too many incorrect codes have been entered. Please request a new code." };
  }
  const done = await one(
    "UPDATE phone_call_codes SET used_at = $2 WHERE id = $1 AND used_at = 0 RETURNING id",
    [row.id, now]
  );
  // The channel it went out on: a call is "voice", WhatsApp and SMS "code"
  // (users/phoneProof.js records how the number was proven).
  return done ? { ok: true, channel: String(row.channel || "call") } : { ok: false, error: "This code was already used." };
}

/** Old rows are useless after a day; the scheduler or a test may call this. */
async function prune(now = Date.now()) {
  await migrate();
  await run("DELETE FROM phone_call_codes WHERE created_at < $1", [now - 2 * DAY]);
}

const USER_TABLES = [["phone_call_codes", "user_id"]];

module.exports = {
  migrate, configured, channel, channels, start, check, prune, taskFor, spoken, callable, newCode,
  CallCodeError, USER_TABLES, LIMITS, TTL_MS, MAX_TRIES,
  _setDial: (fn) => { dial = fn || placeBolnaCall; },
  _setWhatsApp: (fn) => { sendWhatsApp = fn || sendWhatsAppCloud; },
  _setSms: (fn) => { sendSms = fn || sendMsg91; },
};
