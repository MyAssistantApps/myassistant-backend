/**
 * Phone verification — the identity spine of agent-to-agent messaging.
 *
 *   GET  /phone          → { phone, verified }
 *   GET  /phone/methods  → { sim, call, typed }   which ways this server accepts
 *   POST /phone/call-code   { phone, via? } → { ok, expiresAt, channel }  a 6-digit code
 *                                             by WhatsApp, SMS, or read out by our caller
 *   POST /phone/call-verify { phone, code } → { ok, phone, user }
 *   POST /phone/verify   { pnvToken }      → { ok, phone, user }
 *
 * The number is never taken from the request body. The app runs Firebase
 * Phone Number Verification: Google reads the number of the SIM in the
 * phone from its carrier, with the user's consent, and signs it into a
 * token (services/pnv.js). We verify that token and read the number out of
 * its VERIFIED subject, so a caller cannot assert a number they do not
 * control. The SMS code (Firebase Auth) this replaced was removed on
 * 2026-09-29; builds up to 122 that still send one are told to update.
 *
 * That matters more here than in a typical signup: a phone number is the
 * address other people's agents deliver to. Letting someone claim a number
 * they do not own would let them receive another household member's
 * messages — the "tell mom I'll be late" note would go to a stranger.
 */
const express = require("express");
const db = require("../db");
const pnv = require("../services/pnv");
const callCode = require("../services/callCode");
const phoneProof = require("../users/phoneProof");
const { normalizePhone } = require("../users/phone");

const router = express.Router();

router.get("/", async (req, res) => {
  const user = await db.findById(Number(req.user?.sub));
  if (!user) return res.status(404).json({ error: "user not found" });
  res.json({
    phone: user.phone_number || null,
    verified: Boolean(user.phone_verified_at),
  });
});

/**
 * THE ACCOUNT MAY BE GONE. 2026-09-25: the owner deleted every account
 * from the admin panel, including the one his own phone was signed in
 * to. The session token still verifies (it is signed, not looked up), so
 * both verify paths ran against a user that no longer exists, crashed
 * reading it back (publicUser(null)), and the app showed its catch-all
 * "Could not reach the server". Say what actually happened, as JSON the
 * app already displays, before touching anything.
 */
const ACCOUNT_GONE = "This account no longer exists. Please tap Sign Out, then sign in again.";
async function accountGone(uid) {
  return !(await db.findById(uid).catch(() => null));
}

const TAKEN = "This number is already registered to another account.";

/**
 * Give [phone] to [uid] as its verified number. One number, one account:
 * deliberately a hard stop rather than a silent move — agent messages are
 * addressed by number, so reassigning one would redirect a real person's
 * mail. Answers the request itself when it cannot (409) and returns false.
 */
async function assignNumber(uid, phone, res, method) {
  const existing = await db.one(
    `SELECT id FROM users WHERE phone_number = $1 LIMIT 1`,
    [phone]
  );
  if (existing && existing.id !== uid) {
    res.status(409).json({ error: TAKEN });
    return false;
  }
  const how = phoneProof.METHODS.has(method) ? method : "typed";
  try {
    // HOW it was verified is kept with it (users/phoneProof.js). Typing a
    // number that this account has already PROVEN does not un-prove it.
    await db.run(
      `UPDATE users SET
              phone_verified_method = CASE
                WHEN $4 = 'typed' AND phone_number = $1 AND phone_verified_at IS NOT NULL
                     AND phone_verified_method <> 'typed' THEN phone_verified_method
                ELSE $4 END,
              phone_number = $1, phone_verified_at = $2
        WHERE id = $3`,
      [phone, Date.now(), uid, how]
    );
  } catch (e) {
    // The partial unique index is the real guarantee; the SELECT above only
    // makes the common case a friendly message. Two devices verifying the
    // same number at once land here.
    if (/duplicate key|unique/i.test(String(e.message))) {
      res.status(409).json({ error: TAKEN });
      return false;
    }
    throw e;
  }
  return true;
}

// What the verify screen may offer. "sim" is Phone Number Verification;
// "typed" is the testing switch below. The app asks rather than assumes.
/**
 * THE PHONE STEP IS OPTIONAL AT SIGN-UP (owner, 2026-12-08). PHONE_STEP=
 * optional (the default) lets anyone finish sign-up without a number
 * ("Not Now"); a verified number is still required for AI calls, cashback
 * withdrawals, gift credits and the Professional trial, each checked where
 * it happens. PHONE_STEP=required brings back the old gate (only a typed
 * claim's testing switch could skip it).
 */
const phoneStepOptional = () => String(process.env.PHONE_STEP || "optional").trim().toLowerCase() !== "required";

router.get("/methods", (_req, res) =>
  // `call` keeps its name for older app builds: "a code can be sent".
  // `channel` says how ("whatsapp" or "call"), for the wording.
  // `skip`: the step can be left for later.
  res.json({ sim: pnv.configured(), call: callCode.configured(), channel: callCode.channel(),
    channels: callCode.channels(), typed: devVerifyAllowed(), skip: phoneStepOptional() || devVerifyAllowed() })
);

/**
 * PROOF BY VOICE CALL (2026-11-14). Phone Number Verification does not
 * cover Indian carriers, so this is how an Indian number is proven: our
 * Bolna caller rings it and reads a 6-digit code (services/callCode.js has
 * the security notes — the code never reaches the requesting account).
 */
// Per address as well as per account (security audit 2026-12-03): fake
// accounts from one machine could otherwise use up the day's verification
// calls and ring strangers. 15 a day leaves room for a shared carrier IP.
const callCodeByIp = require("express-rate-limit")({
  windowMs: 24 * 3600 * 1000, max: 15, standardHeaders: false, legacyHeaders: false,
  message: { error: "Too many verification codes from this network today. Please try again tomorrow." },
});
router.post("/call-code", callCodeByIp, async (req, res) => {
  const uid = Number(req.user?.sub);
  if (!Number.isFinite(uid)) return res.status(401).json({ error: "unauthorized" });
  if (await accountGone(uid)) return res.status(401).json({ error: ACCOUNT_GONE });
  const phone = normalizePhone(req.body?.phone);
  if (!phone) return res.status(400).json({ error: "Please enter a valid phone number." });
  // Do not ring a number that already belongs to someone else.
  const owner = await db.one("SELECT id FROM users WHERE phone_number = $1 LIMIT 1", [phone]);
  if (owner && owner.id !== uid) return res.status(409).json({ error: TAKEN });
  try {
    // `via` asks for one channel ("sms" for "Send by SMS Instead").
    const via = ["whatsapp", "sms", "call"].includes(req.body?.via) ? req.body.via : undefined;
    const r = await callCode.start(uid, phone, { via });
    res.json({ ok: true, phone, expiresAt: r.expiresAt, channel: r.channel });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.status ? e.message : "Unable to send the code." });
  }
});

router.post("/call-verify", async (req, res) => {
  const uid = Number(req.user?.sub);
  if (!Number.isFinite(uid)) return res.status(401).json({ error: "unauthorized" });
  if (await accountGone(uid)) return res.status(401).json({ error: ACCOUNT_GONE });
  const phone = normalizePhone(req.body?.phone);
  if (!phone) return res.status(400).json({ error: "Please enter a valid phone number." });
  const v = await callCode.check(uid, phone, req.body?.code);
  if (!v.ok) return res.status(400).json({ error: v.error });
  if (!(await assignNumber(uid, phone, res, phoneProof.methodForChannel(v.channel)))) return;
  const user = await db.findById(uid);
  res.json({ ok: true, phone, user: db.publicUser(user) });
});

router.post("/verify", async (req, res) => {
  const uid = Number(req.user?.sub);
  if (!Number.isFinite(uid)) return res.status(401).json({ error: "unauthorized" });
  // Builds up to 122 send the SMS code's Firebase ID token; that way in is
  // gone. The old app shows this text as it stands.
  if (req.body?.firebaseIdToken && !req.body?.pnvToken) {
    return res.status(426).json({ error: "Please update the app to verify your number." });
  }
  if (!pnv.configured()) {
    return res.status(503).json({ error: "phone verification unavailable" });
  }
  if (await accountGone(uid)) return res.status(401).json({ error: ACCOUNT_GONE });

  const v = await pnv.verify(req.body?.pnvToken);
  if (!v.ok) {
    if (v.error === "unavailable") {
      return res.status(503).json({ error: "Unable to reach Google to verify your number. Please try again in a minute." });
    }
    if (v.error === "expired") {
      return res.status(401).json({ error: "This confirmation has expired. Please tap Confirm again." });
    }
    return res.status(401).json({ error: "invalid verification token" });
  }

  // Google already emits E.164, but normalise anyway: this is the single
  // point where a number enters the system, and everything downstream is an
  // exact-string match.
  const phone = normalizePhone(v.phone);
  if (!phone) return res.status(400).json({ error: "phone number not usable" });

  // A retry after a lost reply: already theirs, nothing to do.
  const me = await db.findById(uid);
  if (me && me.phone_number === phone && me.phone_verified_at) {
    return res.json({ ok: true, phone, user: db.publicUser(me) });
  }
  if (!(await pnv.claimOnce(v.hash, v.expiresAt))) {
    return res.status(401).json({ error: "This confirmation was already used. Please tap Confirm again." });
  }
  if (!(await assignNumber(uid, phone, res, "sim"))) return;

  const user = await db.findById(uid);
  res.json({ ok: true, phone, user: db.publicUser(user) });
});

/**
 * TESTING ONLY — register a number by typing it.
 *
 * Phone Number Verification works only where Google has a deal with the
 * carrier, and in September 2026 that is 12 countries, India not among
 * them: without this switch no tester in India could finish signing up
 * (agent-to-agent messaging is addressed BY phone number). This lets a
 * number be claimed by typing it.
 *
 * GATING: an ungated version of this endpoint is a complete
 * account-takeover primitive — anyone could claim anyone's number and
 * receive their messages. The ALLOW_DEV_PHONE_VERIFY flag is the single
 * gate (the old extra NODE_ENV!=production check was dropped 2026-08-30 at
 * the owner's request so investor-demo/testing phones can register by
 * typing a number in the production deployment); the number still goes
 * through normalisation AND the uniqueness rule.
 *
 * ██ BEFORE MARKET RELEASE: set ALLOW_DEV_PHONE_VERIFY=false (Phone Number
 * ██ Verification in production mode is then the only way in). The boot
 * ██ warning below exists so this cannot be forgotten.
 */
const devVerifyAllowed = () => process.env.ALLOW_DEV_PHONE_VERIFY === "true";

// NARROWING (2026-11-15, security hardening): DEV_PHONE_VERIFY_USERS, a
// comma-separated list of user ids and/or emails, limits typed claims to
// those testers while the switch is on. Unset = everyone (as before).
function devVerifyAllowedFor(user) {
  if (!devVerifyAllowed()) return false;
  const list = String(process.env.DEV_PHONE_VERIFY_USERS || "")
    .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!list.length) return true;
  if (!user) return false;
  return list.includes(String(user.id)) || (user.email && list.includes(String(user.email).toLowerCase()));
}
const devTries = new Map(); // uid -> [ms] of typed claims in the last day

if (devVerifyAllowed()) {
  console.warn(
    "⚠️  ALLOW_DEV_PHONE_VERIFY is ON: phone numbers can be claimed by " +
      "typing them (no proof). Testing only — MUST be off for market release."
  );
}

router.post("/dev-verify", async (req, res) => {
  if (!devVerifyAllowed()) {
    return res.status(403).json({ error: "not available" });
  }
  const uid = Number(req.user?.sub);
  if (!Number.isFinite(uid)) return res.status(401).json({ error: "unauthorized" });
  if (await accountGone(uid)) return res.status(401).json({ error: ACCOUNT_GONE });
  if (!devVerifyAllowedFor(await db.findById(uid))) {
    return res.status(403).json({ error: "not available" });
  }

  const phone = normalizePhone(req.body?.phone);
  if (!phone) return res.status(400).json({ error: "Please enter a valid phone number." });
  // Typed claims carry no proof: a few a day per account, so nobody can
  // walk through numbers looking for unclaimed ones (security review).
  const tries = (devTries.get(uid) || []).filter((t) => Date.now() - t < 86400_000);
  if (tries.length >= 5) {
    return res.status(429).json({ error: "Too many attempts today. Please try again tomorrow." });
  }
  devTries.set(uid, [...tries, Date.now()]);

  if (!(await assignNumber(uid, phone, res, "typed"))) return;

  console.warn(`phone: DEV verify (typed) — user ${uid} claimed …${String(phone).slice(-4)}`);
  const user = await db.findById(uid);
  res.json({ ok: true, phone, user: db.publicUser(user) });
});

/**
 * TESTING: finish registration WITHOUT a number (owner, 2026-12-02: "only
 * during the registration we need phone number verification"). Marks the
 * step as done on the account, so signing in again does not ask again. No
 * number is claimed, so nothing that needs a verified number opens up.
 * Same single gate as the typed claim: off when ALLOW_DEV_PHONE_VERIFY is.
 */
router.post("/skip", async (req, res) => {
  const uid = Number(req.user?.sub);
  if (!Number.isFinite(uid)) return res.status(401).json({ error: "unauthorized" });
  if (await accountGone(uid)) return res.status(401).json({ error: ACCOUNT_GONE });
  if (!phoneStepOptional() && !devVerifyAllowedFor(await db.findById(uid))) {
    return res.status(403).json({ error: "not available" });
  }
  await db.run("UPDATE users SET phone_skipped_at = $1 WHERE id = $2 AND phone_skipped_at IS NULL", [Date.now(), uid]);
  res.json({ ok: true, user: db.publicUser(await db.findById(uid)) });
});

module.exports = router;
module.exports.ACCOUNT_GONE = ACCOUNT_GONE;
module.exports.devVerifyAllowedFor = devVerifyAllowedFor; // tests
