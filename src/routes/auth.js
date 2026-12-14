/**
 * AUTH ROUTES
 * -----------
 * POST /auth/signup  { email, password, name }        → { token, user }
 * POST /auth/login   { email, password }              → { token, user }
 * POST /auth/google  { idToken }                      → { token, user }
 * POST /auth/apple   { identityToken, name? }         → { token, user }
 * POST /auth/forgot  { email }  a code to the account's verified phone
 * POST /auth/reset   { email, code, password }        → { token, user }
 * GET  /auth/me      (Authorization: Bearer <token>)  → { user }
 *
 * All flows end the same way: we issue OUR OWN session JWT (30 days).
 * The app stores that one token and sends it on every request — it never
 * needs to juggle Google/Apple token refresh.
 */
const router = require("express").Router();
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { OAuth2Client } = require("google-auth-library");
const { createRemoteJWKSet, jwtVerify } = require("jose");

const db = require("../db");
const { verifySession } = require("../middleware/auth");
const loginGuard = require("../services/loginGuard");
const capacity = require("../users/capacity");

const JWT_SECRET = process.env.JWT_SECRET;
const SESSION_DAYS = 30;
// A real bcrypt hash of a random string: compared against when the account
// does not exist, so "no such user" costs the same time as "wrong password".
const DUMMY_HASH = bcrypt.hashSync(require("crypto").randomBytes(16).toString("hex"), 10);

const googleClient = new OAuth2Client();
// Apple publishes its signing keys here; jose caches them for us.
const appleJwks = createRemoteJWKSet(new URL("https://appleid.apple.com/auth/keys"));

function issueSession(user) {
  return jwt.sign({ uid: user.id }, JWT_SECRET, { expiresIn: `${SESSION_DAYS}d` });
}

function respond(res, user, isNew = false) {
  // Every sign-in path ends here, so a paused account is refused here —
  // verifySession then keeps any token it already holds from working.
  if (user.status === "paused") {
    return res.status(403).json({ error: "This account has been paused. Please contact support for assistance." });
  }
  // isNew → the app shows the one-time sign-up interview.
  res.json({ token: issueSession(user), user: db.publicUser(user), isNew });
}

/** Apple sends email_verified as a boolean or as the string "true". */
const isTrue = (v) => v === true || v === "true";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ---------------- EMAIL ----------------

router.post("/signup", async (req, res) => {
  const { email, password, name, gender } = req.body || {};
  if (!EMAIL_RE.test(email || "")) {
    return res.status(400).json({ error: "Please enter a valid email address." });
  }
  if (typeof password !== "string" || password.length < 8) {
    return res.status(400).json({ error: "Password must contain at least 8 characters." });
  }
  if (await db.findByEmail(email)) {
    return res.status(409).json({ error: "An account already exists for this email address. Please sign in instead." });
  }
  // When the system is full, a new person joins the waitlist (users/capacity.js).
  try {
    await capacity.admit({ email, name, provider: "email" });
  } catch (e) {
    if (e instanceof capacity.CapacityFull) return res.status(503).json({ error: e.message, code: e.code });
    throw e;
  }
  let user;
  try {
    user = await db.createUser({
    email,
    name: typeof name === "string" ? name.trim().slice(0, 100) : null,
    passwordHash: await bcrypt.hash(password, 10),
    provider: "email",
    gender: db.cleanGender(gender),
  });
  } catch (e) {
    // A double-tap on "Create account" races the existence check above.
    if (e && e.code === "23505") {
      return res.status(409).json({ error: "An account already exists for this email address. Please sign in instead." });
    }
    throw e;
  }
  respond(res, user, true);
});

router.post("/login", async (req, res) => {
  const { email, password } = req.body || {};
  if (typeof email !== "string" || typeof password !== "string") {
    return res.status(400).json({ error: "Please enter your email address and password." });
  }
  // Per-account throttle on top of the per-IP one (services/loginGuard.js).
  if (loginGuard.locked(email)) return res.status(429).json({ error: loginGuard.LOCKED_MESSAGE });
  const user = await db.findByEmail(email);
  // Same error for "no user" and "wrong password" — don't leak which emails
  // exist. A missing account still pays for one bcrypt compare, so the
  // response time does not tell them apart either.
  const ok = user && user.password_hash
    ? await bcrypt.compare(password, user.password_hash)
    : (await bcrypt.compare(password, DUMMY_HASH), false);
  if (!ok) {
    loginGuard.failed(email);
    return res.status(401).json({ error: "The email address and password do not match. Please check and try again." });
  }
  loginGuard.succeeded(email);
  respond(res, user);
});

// ---------------- FORGOT PASSWORD (2026-12-14) ----------------
//
// An email account proves it is yours with the phone number it verified:
// a 6-digit code reaches that number the same way phone verification does
// (services/callCode.js: WhatsApp, SMS or a call that reads it out; HMAC'd,
// 10 minutes, 5 tries). The answer to /forgot is the same whether or not
// the account exists, so it does not tell anyone which emails have one.
const FORGOT_SENT = "If this email address has an account with a verified phone number, a 6-digit code is on its way to that number.";
const RESET_BAD = "The code is not correct or has expired. Please request a new code.";
const forgotByIp = require("express-rate-limit")({
  windowMs: 24 * 3600 * 1000, max: 10, standardHeaders: false, legacyHeaders: false,
  message: { error: "Too many password reset requests from this network today. Please try again tomorrow." },
});

router.post("/forgot", forgotByIp, async (req, res) => {
  const email = String(req.body?.email || "").trim();
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: "Please enter a valid email address." });
  const callCode = require("../services/callCode");
  // Checked before the account, so the answer is the same for everyone.
  if (!callCode.channels().length) return res.status(503).json({ error: "Password reset is unavailable right now. Please try again later." });
  const user = await db.findByEmail(email).catch(() => null);
  if (user && user.password_hash && user.phone_number && user.status !== "paused") {
    // A limit reached stays silent too: an answer only an account gets would tell.
    await callCode.start(user.id, user.phone_number)
      .catch((e) => console.warn("[auth] forgot: code not sent:", e && e.message));
  }
  res.json({ ok: true, message: FORGOT_SENT });
});

router.post("/reset", async (req, res) => {
  const email = String(req.body?.email || "").trim();
  const { code, password } = req.body || {};
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: "Please enter a valid email address." });
  if (typeof password !== "string" || password.length < 8) {
    return res.status(400).json({ error: "Password must contain at least 8 characters." });
  }
  const user = await db.findByEmail(email).catch(() => null);
  if (!user || !user.password_hash || !user.phone_number) {
    await bcrypt.compare(password, DUMMY_HASH); // same time either way
    return res.status(400).json({ error: RESET_BAD });
  }
  const v = await require("../services/callCode").check(user.id, user.phone_number, code);
  if (!v.ok) return res.status(400).json({ error: /6-digit/.test(v.error || "") ? v.error : RESET_BAD });
  if (user.status === "paused") {
    return res.status(403).json({ error: "This account has been paused. Please contact support for assistance." });
  }
  const nowSec = Math.floor(Date.now() / 1000);
  // A new password signs out every other device (anyone who knew the old one).
  await db.run("UPDATE users SET password_hash = $2, sessions_valid_after = $3 WHERE id = $1",
    [user.id, await bcrypt.hash(password, 10), nowSec + 1]);
  loginGuard.succeeded(email);
  try { require("../audit/log").record(user.id, "auth.password_reset", "Password reset with a code sent to the verified phone"); } catch (_) {}
  const token = jwt.sign({ uid: user.id, iat: nowSec + 1 }, JWT_SECRET, { expiresIn: `${SESSION_DAYS}d` });
  res.json({ token, user: db.publicUser(user), isNew: false });
});

// ---------------- GOOGLE ----------------

/**
 * Which Google web clients may mint a sign-in token for us. Normally one:
 * GOOGLE_WEB_CLIENT_ID. During a move to a new OAuth client, installed
 * apps still carry the OLD client id until they update, so
 * GOOGLE_WEB_CLIENT_ID_LEGACY (comma-separated) keeps them signing in.
 * Google's `sub` is the same person across clients, so an account signed
 * in through either one is the same account. Remove the legacy value once
 * every install is on the new build.
 */
function googleAudiences() {
  const legacy = String(process.env.GOOGLE_WEB_CLIENT_ID_LEGACY || "")
    .split(",").map((s) => s.trim()).filter(Boolean);
  return [process.env.GOOGLE_WEB_CLIENT_ID, ...legacy, ...DEMO_GOOGLE_CLIENTS].filter(Boolean);
}

/**
 * THE INVESTOR DEMO APP (com.myassistant.myassistant.demo, 2026-11-15)
 * signs in through the Firebase project's web client: Google ties that
 * package's Android sign-in to Firebase project hari-62ec0, so its tokens
 * carry this audience. Same person, same `sub`, same account. Client ids
 * are public identifiers, not secrets. Override with GOOGLE_WEB_CLIENT_ID_DEMO.
 */
const DEMO_GOOGLE_CLIENTS = String(
  process.env.GOOGLE_WEB_CLIENT_ID_DEMO ||
    "134941649419-9u0hmtpljbgm9m9kihar08g2ms953v8r.apps.googleusercontent.com"
).split(",").map((s) => s.trim()).filter(Boolean);

router.post("/google", async (req, res) => {
  const { idToken } = req.body || {};
  if (!idToken) return res.status(400).json({ error: "idToken required" });
  // With no audience, verifyIdToken accepts a token minted for ANY Google
  // app — refuse rather than skip the check.
  if (!process.env.GOOGLE_WEB_CLIENT_ID) {
    return res.status(503).json({ error: "Google sign-in is currently unavailable. Please use another sign-in method." });
  }
  try {
    const ticket = await googleClient.verifyIdToken({
      idToken,
      audience: googleAudiences(),
    });
    const p = ticket.getPayload();
    const { user, created } = await db.upsertSocialUser({
      provider: "google",
      sub: p.sub,
      email: p.email,
      emailVerified: p.email_verified === true,
      name: p.name,
      admit: capacity.admit,
    });
    respond(res, user, created);
  } catch (e) {
    if (e instanceof capacity.CapacityFull) return res.status(503).json({ error: e.message, code: e.code });
    console.error("Google verifyIdToken error:", String((e && e.message) || e).slice(0, 200));
    res.status(401).json({ error: "Unable to confirm your Google sign-in. Please try again." });
  }
});

// ---------------- APPLE ----------------

router.post("/apple", async (req, res) => {
  const { identityToken, name } = req.body || {};
  if (!identityToken) return res.status(400).json({ error: "identityToken required" });
  // jose skips the audience check when it is undefined — same hole as Google.
  if (!process.env.APPLE_BUNDLE_ID) {
    return res.status(503).json({ error: "Apple sign-in is currently unavailable. Please use another sign-in method." });
  }
  try {
    const { payload } = await jwtVerify(identityToken, appleJwks, {
      issuer: "https://appleid.apple.com",
      audience: process.env.APPLE_BUNDLE_ID, // e.g. com.yourorg.myassistant
    });
    const { user, created } = await db.upsertSocialUser({
      provider: "apple",
      sub: payload.sub,
      email: payload.email || null,
      emailVerified: isTrue(payload.email_verified),
      // Apple only sends the name on FIRST sign-in, and only to the app —
      // the app forwards it here so we don't lose it.
      name: typeof name === "string" ? name.trim().slice(0, 100) : null,
      admit: capacity.admit,
    });
    respond(res, user, created);
  } catch (e) {
    if (e instanceof capacity.CapacityFull) return res.status(503).json({ error: e.message, code: e.code });
    res.status(401).json({ error: "Unable to confirm your Apple sign-in. Please try again." });
  }
});

// ---------------- SESSION ----------------

router.patch("/me", async (req, res) => {
  const authz = req.get("Authorization") || "";
  if (!authz.startsWith("Bearer ")) return res.status(401).json({ error: "token required" });
  try {
    const v = await verifySession(authz.slice(7));
    if (v.error) return res.status(v.status).json({ error: v.error });
    const uid = v.user.id;
    const { gender } = req.body || {};
    if (gender !== undefined && db.cleanGender(gender) === null && gender !== null) {
      return res.status(400).json({ error: "gender must be male, female or other" });
    }
    const user = await db.setGender(uid, gender);
    if (!user) return res.status(401).json({ error: "account not found" });
    res.json({ user: db.publicUser(user) });
  } catch (e) {
    console.warn("[auth] gender update failed:", e && e.message);
    res.status(503).json({ error: "The service is temporarily unavailable. Please try again shortly." });
  }
});

router.get("/me", async (req, res) => {
  const authz = req.get("Authorization") || "";
  if (!authz.startsWith("Bearer ")) return res.status(401).json({ error: "token required" });
  try {
    const v = await verifySession(authz.slice(7));
    if (v.error) return res.status(v.status).json({ error: v.error });
    // Sliding renewal: a session older than a week gets a fresh 30-day
    // token, so someone who opens the app regularly is never signed out.
    const ageDays = (Date.now() / 1000 - Number(v.payload?.iat || 0)) / 86400;
    const out = { user: db.publicUser(v.user) };
    if (v.scope === "session" && ageDays > 7) out.token = issueSession(v.user);
    res.json(out);
  } catch (e) {
    // A throw is the database, not the token — 503 keeps the app signed in.
    console.warn("[auth] /me failed:", e && e.message);
    res.status(503).json({ error: "The service is temporarily unavailable. Please try again shortly." });
  }
});

/**
 * SIGN OUT EVERYWHERE (2026-11-15, security hardening). There was no way
 * to end a session: tokens renew for as long as the app is opened, so a
 * token copied off a phone worked indefinitely. This ends every session
 * token, console token and connected-app key the account has issued
 * (sessions_valid_after), and hands back
 * one fresh token so the device that asked stays signed in when it asks
 * with keepThisDevice:true.
 */
router.post("/logout-all", async (req, res) => {
  const authz = req.get("Authorization") || "";
  if (!authz.startsWith("Bearer ")) return res.status(401).json({ error: "token required" });
  try {
    const v = await verifySession(authz.slice(7));
    if (v.error) return res.status(v.status).json({ error: v.error });
    const nowSec = Math.floor(Date.now() / 1000);
    // +1: a token minted in this same second must not survive.
    await db.run(
      `UPDATE users SET sessions_valid_after = $2 WHERE id = $1`,
      [v.user.id, nowSec + 1]
    );
    try { require("../audit/log").record(v.user.id, "auth.logout_all", "Signed out of every device"); } catch (_) {}
    const out = { ok: true };
    if (req.body && req.body.keepThisDevice === true) {
      // Issued with iat in the future second, so it passes the new cutoff.
      out.token = jwt.sign({ uid: v.user.id, iat: nowSec + 1 }, JWT_SECRET, { expiresIn: `${SESSION_DAYS}d` });
    }
    res.json(out);
  } catch (e) {
    console.warn("[auth] logout-all failed:", e && e.message);
    res.status(503).json({ error: "The service is temporarily unavailable. Please try again shortly." });
  }
});

module.exports = router;
module.exports.googleAudiences = googleAudiences; // tests
