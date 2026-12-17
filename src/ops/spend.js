/**
 * ─────────────────────────────────────────────────────────────────────────
 *  THE SPEND METER (2026-10-09). Owner: "a clear dashboard of how many
 *  people used how much, who uses more, how much spent".
 *
 *  Nothing recorded what a request cost. Now every paid call the server
 *  makes is written to ai_spend: who it was for, what for (chat, search,
 *  transcribe, speech, image, embed, voice session, phone call), the
 *  model, the tokens or seconds, and its price in US dollars by the table
 *  below. The admin dashboard sums it per day, per user, per feature.
 *
 *  WHO: the request's signed-in user, found through AsyncLocalStorage
 *  (bind() wraps every request once, after the body parser), or given
 *  outright (a Bolna call knows its user). Background work with no user
 *  is recorded as unattributed.
 *
 *  THE PHONE'S OWN VOICE talks to OpenAI directly; the server only opens
 *  the session. Opening one is a small reservation (sessionReserve) and
 *  each spoken turn is metered when the phone records it (liveTurn), from
 *  OpenAI's own token counts when the app sends them. The exact bill is
 *  OpenAI's, which the dashboard reads when OPENAI_ADMIN_KEY (an
 *  organisation admin key) is set — billed() below.
 *
 *  Prices are estimates from OpenAI's list prices (USD per 1M tokens,
 *  October 2026); SPEND_PRICES (JSON, same shape) overrides any of them.
 *  Never throws, never slows a request: a write that fails is dropped.
 * ─────────────────────────────────────────────────────────────────────────
 */
const { AsyncLocalStorage } = require("async_hooks");

const als = new AsyncLocalStorage();

// [input, cached input, output] USD per 1M tokens; longest prefix wins.
const TOKEN_PRICES = {
  "gpt-6-luna": [0.10, 0.01, 0.50],
  "gpt-5.4-nano": [0.20, 0.02, 1.25],
  "gpt-5.4-mini": [0.75, 0.075, 4.50],
  "gpt-5-nano": [0.05, 0.005, 0.40],
  "gpt-5-mini": [0.25, 0.025, 2.00],
  "gpt-5": [1.25, 0.125, 10.00],
  "gpt-4.1-nano": [0.10, 0.025, 0.40],
  "gpt-4.1-mini": [0.40, 0.10, 1.60],
  "gpt-4.1": [2.00, 0.50, 8.00],
  "gpt-4o-mini-transcribe": [1.25, 1.25, 5.00],
  "gpt-4o-transcribe": [2.50, 2.50, 10.00],
  "gpt-4o-mini-tts": [0.60, 0.60, 12.00],
  "gpt-4o-mini": [0.15, 0.075, 0.60],
  "gpt-4o": [2.50, 1.25, 10.00],
  "gpt-image-1-mini": [2.00, 0.20, 8.00],
  "gpt-image-1": [5.00, 1.25, 40.00],
  // gpt-image-2 (OpenAI pricing page, checked 2026-12-17): text in $5 /
  // cached $1.25; image in $8 / cached $2; image OUT $30 (was metered at $40).
  // The output is what a picture is mostly made of, so [2] is the image rate.
  "gpt-image-2": [5.00, 1.25, 30.00],
  "text-embedding-3-small": [0.02, 0.02, 0],
  "text-embedding-3-large": [0.13, 0.13, 0],
  // The original gpt-realtime (and its dated snapshots): text out $16.
  "gpt-realtime": [4.00, 0.40, 16.00],
  // gpt-realtime-2.1, the Live model (openai.js models.realtime): text out
  // is $24, not $16 (pricing page 2026-12-17), so Live was under-counted.
  "gpt-realtime-2.1": [4.00, 0.40, 24.00],
  "gpt-realtime-mini": [0.60, 0.06, 2.40],
  // The same models' AUDIO tokens (what a spoken turn is mostly made of).
  // Looked up by audioPriceOf(), never by prefix from a text model name.
  "gpt-realtime-audio": [32.00, 0.40, 64.00],
  "gpt-realtime-mini-audio": [10.00, 0.30, 20.00],
};
// Flat rates for what is not billed by the token.
const FLAT = {
  transcribeMinute: { "gpt-4o-mini-transcribe": 0.003, "gpt-4o-transcribe": 0.006, "whisper-1": 0.006 },
  speechMinute: 0.015, // gpt-4o-mini-tts, ~900 characters a minute
  webSearchCall: 0.01,
};

function overrides() {
  try {
    const j = JSON.parse(process.env.SPEND_PRICES || "{}");
    return j && typeof j === "object" ? j : {};
  } catch (_) {
    return {};
  }
}

function priceOf(model) {
  const m = String(model || "").toLowerCase();
  const table = { ...TOKEN_PRICES, ...overrides() };
  let best = null;
  for (const k of Object.keys(table)) {
    if (m.startsWith(k.toLowerCase()) && (!best || k.length > best.length)) best = k;
  }
  const p = best ? table[best] : null;
  return Array.isArray(p) && p.length >= 3 ? p.map(Number) : null;
}

/** USD for a token count on a model; 0 when the model is not priced. */
function tokenCost(model, { input = 0, cached = 0, output = 0 }) {
  const p = priceOf(model);
  if (!p) return 0;
  const fresh = Math.max(0, input - cached);
  return (fresh * p[0] + cached * p[1] + output * p[2]) / 1e6;
}

/** The feature an OpenAI path pays for. */
function featureOf(path) {
  const p = String(path || "");
  if (p.startsWith("/chat/completions")) return "chat";
  if (p.startsWith("/responses")) return "search";
  if (p.startsWith("/audio/transcriptions")) return "transcribe";
  if (p.startsWith("/audio/speech")) return "speech";
  if (p.startsWith("/images")) return "image";
  if (p.startsWith("/embeddings")) return "embed";
  if (p.startsWith("/realtime") || p.startsWith("/live")) return "voice_session";
  return "other";
}

/** Tokens out of any OpenAI usage object (chat, responses, audio, image). */
function tokensOf(u) {
  if (!u || typeof u !== "object") return { input: 0, cached: 0, output: 0 };
  const input = Number(u.prompt_tokens ?? u.input_tokens ?? 0) || 0;
  const output = Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0;
  const det = u.prompt_tokens_details || u.input_tokens_details || {};
  const cached = Number(det.cached_tokens || 0) || 0;
  return { input, cached: Math.min(cached, input), output };
}

/** The signed-in user of the request this code runs for, if any. */
function currentUser() {
  const s = als.getStore();
  const sub = s && s.req && s.req.user && s.req.user.sub;
  const n = Number(s && s.userId) || Number(sub);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Express middleware: remember the request for currentUser(). */
function bind() {
  return (req, _res, next) => als.run({ req }, next);
}

/** Runs fn as the given user (background work that knows who it is for). */
function as(userId, fn) {
  return als.run({ userId: Number(userId) || null }, fn);
}

let migrated = false;
async function migrate(exec) {
  await exec(`
    CREATE TABLE IF NOT EXISTS ai_spend (
      id            BIGSERIAL PRIMARY KEY,
      at            BIGINT NOT NULL,
      user_id       INTEGER,
      provider      TEXT NOT NULL DEFAULT 'openai',
      feature       TEXT NOT NULL DEFAULT 'other',
      model         TEXT NOT NULL DEFAULT '',
      tokens_in     INTEGER NOT NULL DEFAULT 0,
      tokens_cached INTEGER NOT NULL DEFAULT 0,
      tokens_out    INTEGER NOT NULL DEFAULT 0,
      units         DOUBLE PRECISION NOT NULL DEFAULT 0,
      cost_usd      DOUBLE PRECISION NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_ai_spend_at ON ai_spend (at);
    CREATE INDEX IF NOT EXISTS idx_ai_spend_user ON ai_spend (user_id, at);
  `);
  migrated = true;
}

/** Writes one row. Never throws, never awaited by a request. */
function record({ userId, provider = "openai", feature = "other", model = "", tokens = {}, units = 0, cost = 0, chargeAs = "" } = {}) {
  try {
    const uid = userId === undefined ? currentUser() : Number(userId) || null;
    const t = { input: 0, cached: 0, output: 0, ...tokens };
    const usd = Number.isFinite(Number(cost)) ? Math.max(0, Number(cost)) : 0;
    const db = require("../db");
    db.run(
      `INSERT INTO ai_spend (at, user_id, provider, feature, model, tokens_in, tokens_cached, tokens_out, units, cost_usd)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [Date.now(), uid, String(provider).slice(0, 20), String(feature).slice(0, 30), String(model || "").slice(0, 60),
        Math.round(t.input) || 0, Math.round(t.cached) || 0, Math.round(t.output) || 0, Number(units) || 0, usd]
    ).catch(() => {});
    // THE WALLET: the three paid actions that are not a turn. Never awaited.
    if (uid) {
      const billing = require("../billing/service");
      if (feature === "image") billing.chargeAction(uid, chargeAs || "image", Math.max(1, Number(units) || 1)).catch(() => {});
      else if (feature === "search" && Number(units) > 0) billing.chargeAction(uid, "web_search", Number(units)).catch(() => {});
      else if (feature === "phone_call" && Number(units) > 0) {
        billing.chargeAction(uid, "call_minute", Math.max(0.25, Math.round((Number(units) / 60) * 100) / 100)).catch(() => {});
      }
    }
  } catch (_) { /* the meter must never break a request */ }
}

/**
 * WHAT OPENING A VOICE SESSION COUNTS FOR (REALTIME_SESSION_USD, default
 * 0.02).
 *
 * It was 0.10, "a few minutes of audio", charged every time the app OPENED
 * a session. The app opens one whenever it comes to the front and after
 * every conversation, so that it answers at the first tap; most are never
 * spoken to, and an unspoken session costs OpenAI nothing. At 0.10 the
 * $3-a-day user cap was used up by the app being opened about 28 times:
 * on 2026-12-05 and 2026-12-07 the client was refused ALL AI (voice, chat,
 * transcription) from the evening until 00:00 UTC, having spent well under
 * a dollar ("it works at first; after closing and reopening, it breaks").
 * An unverified account ($0.50) got five opens.
 *
 * So opening is now a small reservation, and what is actually said is
 * metered turn by turn (liveTurn below). The daily session COUNT caps
 * (ops/budget.js) still bound a script that only opens sessions.
 */
function sessionReserve() {
  const raw = process.env.REALTIME_SESSION_USD;
  const n = Number(raw);
  return raw !== undefined && String(raw).trim() !== "" && Number.isFinite(n) && n >= 0 ? n : 0.02;
}

const LIVE_TURN_MAX_USD = 0.5;
const count = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.round(n), 2_000_000) : 0;
};

/**
 * What one spoken turn on the fast voice cost, in USD.
 *
 * [usage] is OpenAI's own count, summed by the phone over the turn's
 * replies (response.done → usage): textIn, audioIn, cachedTextIn,
 * cachedAudioIn, textOut, audioOut. An older app sends none: the cost is
 * then estimated from the words (about 15 characters a second; 10 audio
 * tokens a second heard, 20 spoken) and the session's instruction and
 * tools, re-read (cached) for every reply.
 * The phone's numbers are not proof, so one turn never counts for more
 * than LIVE_TURN_MAX_USD; the session count caps bound the rest.
 */
/** The audio-token prices of a realtime model (mini has its own). */
function audioPriceOf(model) {
  const m = String(model || "").toLowerCase();
  return priceOf(/^gpt-realtime-mini/.test(m) ? "gpt-realtime-mini-audio" : "gpt-realtime-audio") ||
    TOKEN_PRICES["gpt-realtime-audio"];
}

function liveTurnCost({ model = "gpt-realtime", usage, heardChars = 0, replyChars = 0, replies = 1 } = {}) {
  const text = priceOf(model) || TOKEN_PRICES["gpt-realtime"];
  const audio = audioPriceOf(model);
  let t;
  if (usage && typeof usage === "object" && Object.keys(usage).some((k) => count(usage[k]) > 0)) {
    const cachedText = Math.min(count(usage.cachedTextIn), count(usage.textIn));
    const cachedAudio = Math.min(count(usage.cachedAudioIn), count(usage.audioIn));
    t = {
      textIn: count(usage.textIn) - cachedText, cachedText,
      audioIn: count(usage.audioIn) - cachedAudio, cachedAudio,
      textOut: count(usage.textOut), audioOut: count(usage.audioOut), measured: true,
    };
  } else {
    const n = Math.max(1, Math.min(8, Math.round(Number(replies) || 1)));
    const context = Number(process.env.REALTIME_CONTEXT_TOKENS) > 0 ? Number(process.env.REALTIME_CONTEXT_TOKENS) : 6000;
    const heardSec = Math.max(0, Number(heardChars) || 0) / 15;
    const saidSec = Math.max(0, Number(replyChars) || 0) / 15;
    t = {
      textIn: 0, cachedText: context * n,
      audioIn: Math.round(heardSec * 10), cachedAudio: 0,
      textOut: Math.round((Number(replyChars) || 0) / 4), audioOut: Math.round(saidSec * 20), measured: false,
    };
  }
  const usd = (t.textIn * text[0] + t.cachedText * text[1] + t.textOut * text[2] +
    t.audioIn * audio[0] + t.cachedAudio * audio[1] + t.audioOut * audio[2]) / 1e6;
  return {
    usd: Math.min(LIVE_TURN_MAX_USD, Math.max(0, usd)),
    measured: t.measured,
    tokens: { input: t.textIn + t.cachedText + t.audioIn + t.cachedAudio, cached: t.cachedText + t.cachedAudio, output: t.textOut + t.audioOut },
    seconds: Math.round((t.audioIn / 10 + t.audioOut / 20) * 10) / 10,
  };
}

/** Meters one recorded turn of the fast voice (ai/turn.js). Never throws. */
function liveTurn({ userId, model, usage, heardChars, replyChars, replies } = {}) {
  try {
    const c = liveTurnCost({ model, usage, heardChars, replyChars, replies });
    if (!(c.usd > 0)) return c;
    record({ userId, feature: "voice_turn", model: String(model || "gpt-realtime"), tokens: c.tokens, units: c.seconds, cost: c.usd });
    return c;
  } catch (_) {
    return null;
  }
}

/**
 * One OpenAI answer, metered: the path called, the body sent (for the
 * model and the input) and the JSON that came back (for the usage).
 */
function openai(path, body, data, { userId } = {}) {
  try {
    const feature = featureOf(path);
    const model = String((data && data.model) || (body && body.model) || "");
    const usage = data && data.usage;
    const tokens = tokensOf(usage);
    let cost = tokenCost(model, tokens);
    let units = 0;
    let chargeAs = "";
    if (feature === "transcribe" && usage && usage.type === "duration") {
      units = Number(usage.seconds || usage.duration || 0) || 0;
      const rate = FLAT.transcribeMinute[model.replace(/-\d{4}.*$/, "")] ?? 0.006;
      cost = (units / 60) * rate;
    } else if (feature === "speech") {
      const chars = String((body && body.input) || "").length;
      units = chars;
      cost = (chars / 900) * FLAT.speechMinute;
    } else if (feature === "search") {
      const calls = ((data && data.output) || []).filter((o) => o && o.type === "web_search_call").length;
      units = calls;
      cost += calls * FLAT.webSearchCall;
    } else if (feature === "image") {
      units = Array.isArray(data && data.data) ? data.data.length : 1;
      // A medium or low picture is a quarter of a high one or less: its own
      // credit price (billing/service.js image_medium). An edit's form body
      // carries no readable quality, so it is charged as high.
      const q = String((body && body.quality) || (data && data.quality) || "").toLowerCase();
      if (q === "medium" || q === "low") chargeAs = "image_medium";
    } else if (feature === "voice_session") {
      units = 1;
      cost = sessionReserve();
    }
    if (!usage && !units && feature !== "voice_session") return;
    record({ userId, feature, model, tokens, units, cost, chargeAs });
  } catch (_) {}
}

/**
 * A finished Bolna phone call: Bolna reports total_cost in US cents
 * (BOLNA_COST_UNIT=usd if it is ever dollars) and conversation_duration
 * in seconds. Recorded once per execution.
 */
const seenCalls = new Map();
function bolna(userId, body) {
  try {
    const id = String((body && (body.id || body.execution_id)) || "");
    if (!id || seenCalls.has(id)) return;
    seenCalls.set(id, Date.now());
    if (seenCalls.size > 2000) {
      for (const [k, t] of seenCalls) if (Date.now() - t > 6 * 3600_000) seenCalls.delete(k);
    }
    const raw = Number(body.total_cost ?? body.cost ?? 0) || 0;
    const usd = String(process.env.BOLNA_COST_UNIT || "cents").toLowerCase() === "usd" ? raw : raw / 100;
    const secs = Number(body.conversation_duration || body.telephony_data?.duration || 0) || 0;
    record({ userId, provider: "bolna", feature: "phone_call", model: "bolna", units: secs, cost: usd });
  } catch (_) {}
}

/**
 * OpenAI's own bill, per day, when OPENAI_ADMIN_KEY is set: the true
 * total, the phone's voice included. Cached for 15 minutes.
 * Returns { days: [{d, usd}], byLine: [{line, usd}], total } or null.
 */
let billCache = { at: 0, days: 0, value: null };
async function billed(days = 30, { fetchImpl = fetch } = {}) {
  const key = String(process.env.OPENAI_ADMIN_KEY || "").trim();
  if (!key) return null;
  if (billCache.value && billCache.days === days && Date.now() - billCache.at < 15 * 60_000) return billCache.value;
  const start = Math.floor((Date.now() - days * 86400_000) / 1000);
  const byDay = new Map();
  const byLine = new Map();
  let page = "";
  try {
    for (let i = 0; i < 6; i++) {
      const u = new URL("https://api.openai.com/v1/organization/costs");
      u.searchParams.set("start_time", String(start));
      u.searchParams.set("bucket_width", "1d");
      u.searchParams.set("limit", String(Math.min(180, days + 1)));
      u.searchParams.append("group_by", "line_item");
      if (page) u.searchParams.set("page", page);
      const r = await fetchImpl(u, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
      if (!r.ok) return null;
      const j = await r.json();
      for (const b of j.data || []) {
        const d = new Date(Number(b.start_time) * 1000).toISOString().slice(0, 10);
        for (const res of b.results || []) {
          const v = Number(res.amount && res.amount.value) || 0;
          byDay.set(d, (byDay.get(d) || 0) + v);
          const line = String(res.line_item || "other");
          byLine.set(line, (byLine.get(line) || 0) + v);
        }
      }
      if (!j.has_more || !j.next_page) break;
      page = j.next_page;
    }
  } catch (_) {
    return null;
  }
  const value = {
    days: [...byDay.entries()].sort().map(([d, usd]) => ({ d, usd })),
    byLine: [...byLine.entries()].map(([line, usd]) => ({ line, usd })).sort((a, b) => b.usd - a.usd),
    total: [...byDay.values()].reduce((a, b) => a + b, 0),
  };
  billCache = { at: Date.now(), days, value };
  return value;
}

module.exports = {
  bind, as, currentUser, record, openai, bolna, billed, migrate, liveTurn,
  // for tests
  tokenCost, tokensOf, featureOf, priceOf, liveTurnCost, sessionReserve, isMigrated: () => migrated,
};
