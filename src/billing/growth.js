/**
 * ─────────────────────────────────────────────────────────────────────────
 *  THE WALLET — HOW IT GROWS (owner, 2026-12-02: "implement the changes
 *  that you recommended").
 *
 *  WELCOME   credits once, when a new account has a verified number. A
 *            number belongs to one account, so the gift cannot be farmed
 *            by making accounts.
 *  REFERRAL  everyone has a code. A NEW account (inside redeemDays) with a
 *            verified number enters a friend's code once: both get credits.
 *            A person is rewarded for at most maxReferrals friends.
 *  TRIAL     the Professional plan for trialDays, once, for an account
 *            whose work is a practice or a business and that is on Free.
 *
 *  Everything here adds bought-pot credits or a plan through the wallet's
 *  own store, with a reference, so a repeat is applied once. Amounts live
 *  in billing_settings "growth" and can be changed without a deploy.
 *  Nothing runs while the wallet is off.
 * ─────────────────────────────────────────────────────────────────────────
 */
const crypto = require("crypto");
const { query, one, run } = require("../db");
const store = require("./store");

const DEFAULTS = {
  // 200 each (owner, 2026-12-08, was 500): gifts only after a verified
  // phone, so the company's worst case stays fixed.
  welcome: 200, // credits, once
  referrer: 200, // to the person whose code was used
  friend: 200, // to the new person who used it
  maxReferrals: 20,
  redeemDays: 30, // how long after signing up a code can be entered
  trialDays: 14,
  trialCredits: 3000,
  lowAt: 60, // "running low" below this many credits
  streakStep: 5, // a day's return gift: this many credits times the days in a row...
  streakMax: 25, // ...up to this
  streakWeek: 100, // and this on every 7th day in a row
};
const TRIAL_PERSONAS = new Set(["doctor", "advocate", "business", "professional"]);

async function config() {
  const v = (await store.settings()).get("growth");
  const out = { ...DEFAULTS };
  if (v && typeof v === "object") {
    for (const k of Object.keys(DEFAULTS)) {
      if (Number.isInteger(v[k]) && v[k] >= 0 && v[k] <= 1_000_000) out[k] = v[k];
    }
  }
  return out;
}

let migrated = null;
function migrate() {
  if (!migrated) {
    migrated = store.migrate().then(() => run(`
      CREATE TABLE IF NOT EXISTS referral_codes (
        user_id    INTEGER PRIMARY KEY,
        code       TEXT NOT NULL UNIQUE,
        created_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS referrals (
        referred_id INTEGER PRIMARY KEY,
        referrer_id INTEGER NOT NULL,
        at          BIGINT  NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(referrer_id);
      -- ONE TRIAL PER PHONE NUMBER (owner, 2026-12-08), not per account:
      -- a keyed hash of the number, so no number is stored here and the row
      -- outlives a deleted account (which is the point).
      CREATE TABLE IF NOT EXISTS wallet_trial_phones (
        phone_hash TEXT PRIMARY KEY,
        at         BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS wallet_streaks (
        user_id  INTEGER PRIMARY KEY,
        last_day TEXT    NOT NULL,
        days     INTEGER NOT NULL
      );
    `)).then(rebuildTrialMarks).catch((e) => { migrated = null; throw e; });
  }
  return migrated;
}

class GrowthError extends Error {
  constructor(code, message, status = 409) { super(message); this.code = code; this.status = status; }
}

// No 0/O/1/I/L: a code is read out and typed.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function newCode() {
  const b = crypto.randomBytes(7);
  return Array.from(b, (x) => ALPHABET[x % ALPHABET.length]).join("");
}

async function codeFor(userId) {
  await migrate();
  const uid = Number(userId);
  const have = await one("SELECT code FROM referral_codes WHERE user_id = $1", [uid]);
  if (have) return have.code;
  for (let i = 0; i < 5; i++) {
    const r = await one(
      `INSERT INTO referral_codes (user_id, code, created_at) VALUES ($1,$2,$3)
       ON CONFLICT DO NOTHING RETURNING code`, [uid, newCode(), Date.now()]);
    if (r) return r.code;
    const again = await one("SELECT code FROM referral_codes WHERE user_id = $1", [uid]);
    if (again) return again.code;
  }
  throw new Error("could not make a referral code");
}

const userRow = (userId) =>
  one("SELECT id, created_at, phone_verified_at, phone_verified_method, phone_number, persona FROM users WHERE id = $1", [Number(userId)]);

// A number that was only typed (the testing switch) earns nothing here.
const { proven, provenSql } = require("../users/phoneProof");

/**
 * A keyed hash of a verified number: the trial's "used" mark.
 *
 * ITS OWN KEY, PHONE_HASH_SECRET (review, 2026-12-08). It was keyed with
 * JWT_SECRET, so the day that secret is rotated (it signs sessions; rotating
 * it is routine after any scare) every mark would stop matching and every
 * number could take a second trial. Without PHONE_HASH_SECRET the old key
 * is still used, so nothing breaks on a server that has not set it yet; the
 * production config test says so.
 */
function phoneKey() {
  const own = String(process.env.PHONE_HASH_SECRET || "").trim();
  return own || process.env.JWT_SECRET || "trial-phone";
}
function phoneHash(phone, key = phoneKey()) {
  return crypto.createHmac("sha256", key).update(`trial|${String(phone || "").replace(/[^0-9+]/g, "")}`).digest("hex");
}

/**
 * THE MARKS ARE REBUILT FROM THE LEDGER whenever they could be missing:
 * trials started before the marks existed (they left only a ledger row,
 * trial-<user id>), and after the key changes (a mark made with the old key
 * no longer matches). For every account that had a trial and still holds a
 * number, the number's mark is written with today's key. Runs once per key:
 * the key's fingerprint is kept in billing_settings.
 */
async function rebuildTrialMarks() {
  const key = phoneKey();
  const print = crypto.createHmac("sha256", key).update("trial-marks-key").digest("hex").slice(0, 16);
  const had = await one("SELECT value FROM billing_settings WHERE key = 'trial_marks_key'");
  if (had && had.value === print) return 0;
  const rows = await query(
    `SELECT u.phone_number, MIN(l.at) AS at
       FROM wallet_ledger l JOIN users u ON u.id = l.user_id
      WHERE l.ref = 'trial-' || u.id::text AND u.phone_number IS NOT NULL AND u.phone_number <> ''
      GROUP BY u.phone_number`);
  let n = 0;
  for (const r of rows) {
    const made = await one(
      `INSERT INTO wallet_trial_phones (phone_hash, at) VALUES ($1,$2)
       ON CONFLICT (phone_hash) DO NOTHING RETURNING phone_hash`, [phoneHash(r.phone_number, key), Number(r.at) || Date.now()]);
    if (made) n++;
  }
  await run(
    `INSERT INTO billing_settings (key, value, updated_at) VALUES ('trial_marks_key', $1::jsonb, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [JSON.stringify(print), Date.now()]);
  if (n) console.log(`wallet: ${n} trial mark(s) rebuilt from the ledger`);
  return n;
}

/** The welcome credits, once, for an account with a verified number. */
async function welcome(userId) {
  const c = await config();
  if (!c.welcome) return false;
  const u = await userRow(userId);
  if (!proven(u)) return false;
  return store.addPack(userId, c.welcome, { what: "Welcome credits", ref: `welcome-${Number(userId)}` });
}

async function canRedeem(userId, c, u) {
  if (!proven(u)) return false;
  if (Date.now() - Number(u.created_at) > c.redeemDays * 86_400_000) return false;
  return !(await one("SELECT 1 FROM referrals WHERE referred_id = $1", [Number(userId)]));
}

/** A new person enters a friend's code: both get credits, once. */
async function redeem(userId, code) {
  await migrate();
  const c = await config();
  const uid = Number(userId);
  const typed = String(code || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (typed.length < 5 || typed.length > 12) throw new GrowthError("code", "That invite code is not valid.");
  const owner = await one("SELECT user_id FROM referral_codes WHERE code = $1", [typed]);
  if (!owner) throw new GrowthError("code", "That invite code is not valid.");
  const referrer = Number(owner.user_id);
  if (referrer === uid) throw new GrowthError("own", "You cannot use your own invite code.");
  const u = await userRow(uid);
  if (!u) throw new GrowthError("user", "Sign in again to continue.", 401);
  if (!proven(u)) throw new GrowthError("phone", "Verify your phone number to use an invite code.");
  if (await one("SELECT 1 FROM referrals WHERE referred_id = $1", [uid])) {
    throw new GrowthError("used", "An invite code has already been used on this account.");
  }
  if (Date.now() - Number(u.created_at) > c.redeemDays * 86_400_000) {
    throw new GrowthError("late", `An invite code can be entered in the first ${c.redeemDays} days.`);
  }
  // Two people cannot invite each other for credits.
  if (await one("SELECT 1 FROM referrals WHERE referred_id = $1 AND referrer_id = $2", [referrer, uid])) {
    throw new GrowthError("code", "That invite code is not valid.");
  }
  const made = await one(
    `INSERT INTO referrals (referred_id, referrer_id, at) VALUES ($1,$2,$3)
     ON CONFLICT (referred_id) DO NOTHING RETURNING referred_id`, [uid, referrer, Date.now()]);
  if (!made) throw new GrowthError("used", "An invite code has already been used on this account.");
  if (c.friend) await store.addPack(uid, c.friend, { what: "Invite code credits", ref: `invite-friend-${uid}` });
  const n = Number((await one("SELECT COUNT(*)::int AS n FROM referrals WHERE referrer_id = $1", [referrer])).n);
  let referrerPaid = false;
  if (c.referrer && n <= c.maxReferrals) {
    referrerPaid = await store.addPack(referrer, c.referrer, { what: "A friend joined with your code", ref: `invite-referrer-${uid}` });
  }
  return { friendCredits: c.friend, referrer, referrerPaid };
}

async function trialState(userId, c, u, wallet) {
  if (!c.trialDays || !u || !TRIAL_PERSONAS.has(String(u.persona || ""))) return { available: false };
  if (!wallet || wallet.plan !== "free") return { available: false };
  // Only after a verified phone, and once per number (owner, 2026-12-08).
  if (!proven(u) || !u.phone_number) {
    return { available: false, needsNumber: true, days: c.trialDays, credits: c.trialCredits, plan: "professional" };
  }
  await migrate();
  const used = await one("SELECT 1 FROM wallet_ledger WHERE ref = $1", [`trial-${Number(userId)}`])
    || await one("SELECT 1 FROM wallet_trial_phones WHERE phone_hash = $1", [phoneHash(u.phone_number)]);
  return { available: !used, days: c.trialDays, credits: c.trialCredits, plan: "professional" };
}

/** Starts the Professional trial: once, from the Free plan. */
async function startTrial(userId) {
  const c = await config();
  const u = await userRow(userId);
  const w = await store.get(userId);
  const t = await trialState(userId, c, u, w);
  if (t.needsNumber) throw new GrowthError("phone", "Verify your phone number to start the free trial.");
  if (!t.available) throw new GrowthError("trial", "The free trial is not available on this account.");
  // The number's one trial is claimed first, so two accounts on the same
  // number cannot both start one at the same moment.
  const claimed = await one(
    `INSERT INTO wallet_trial_phones (phone_hash, at) VALUES ($1,$2)
     ON CONFLICT (phone_hash) DO NOTHING RETURNING phone_hash`, [phoneHash(u.phone_number), Date.now()]);
  if (!claimed) throw new GrowthError("trial", "The free trial has already been used with this phone number.");
  // The plan's daily allowance as it stands today goes with the pass.
  const plans = await require("./service").table("plans");
  const pro = plans.find((p) => p.id === "professional");
  const ok = await store.setPlan(userId, "professional", c.trialCredits, {
    days: c.trialDays, what: `Professional plan, ${c.trialDays}-day trial`, ref: `trial-${Number(userId)}`,
    freeDaily: pro ? pro.freeDaily : null });
  if (!ok) throw new GrowthError("trial", "The free trial is not available on this account.");
  return { plan: "professional", days: c.trialDays, credits: c.trialCredits };
}

/**
 * COMING BACK (owner, 2026-12-02): the first time the app asks for the
 * wallet on an India day, the person gets a small gift that grows with
 * the days in a row, and a larger one every seventh day. A missed day
 * starts again at one. Verified numbers only, like every gift here.
 * `justEarned` is true only in the answer that gave the gift, so the
 * phone celebrates once.
 */
function dayBefore(day) {
  return new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}
async function checkin(userId, c, u, now = Date.now()) {
  if (!c.streakStep || !proven(u)) return { days: 0, bonus: 0, justEarned: false };
  const uid = Number(userId);
  const today = store.indiaDay(now);
  // One statement decides the day: two requests at once cannot both earn it.
  const row = await one(
    `INSERT INTO wallet_streaks (user_id, last_day, days) VALUES ($1,$2,1)
     ON CONFLICT (user_id) DO UPDATE SET
       days = CASE WHEN wallet_streaks.last_day = $3 THEN wallet_streaks.days + 1 ELSE 1 END,
       last_day = $2
     WHERE wallet_streaks.last_day <> $2
     RETURNING days`, [uid, today, dayBefore(today)]);
  if (!row) {
    const have = await one("SELECT days FROM wallet_streaks WHERE user_id = $1", [uid]);
    return { days: have ? Number(have.days) : 0, bonus: 0, justEarned: false, ...nextGift(c, have ? Number(have.days) : 0) };
  }
  const days = Number(row.days);
  const bonus = giftFor(c, days);
  const given = await store.addPack(uid, bonus, {
    what: days % 7 === 0 ? `${days} days in a row` : (days > 1 ? `Day ${days} in a row` : "Daily gift"),
    ref: `streak-${uid}-${today}` });
  return { days, bonus: given ? bonus : 0, justEarned: Boolean(given), ...nextGift(c, days) };
}
function giftFor(c, days) {
  return Math.min(c.streakStep * days, c.streakMax) + (days % 7 === 0 ? c.streakWeek : 0);
}
function nextGift(c, days) {
  return { tomorrow: giftFor(c, days + 1), weekAt: (Math.floor(days / 7) + 1) * 7, weekBonus: c.streakWeek };
}

/** What the phone shows about invites, the trial, and running low. */
async function status(userId, { wallet, total, streak } = {}) {
  await migrate();
  const c = await config();
  const u = await userRow(userId);
  const [code, mine] = await Promise.all([
    codeFor(userId),
    one("SELECT COUNT(*)::int AS n FROM referrals WHERE referrer_id = $1", [Number(userId)]),
  ]);
  const joined = Number(mine.n);
  return {
    low: total != null && total < c.lowAt,
    streak: streak || { days: 0, bonus: 0, justEarned: false },
    // What the gifts are worth, at the smallest pack's price.
    welcome: c.welcome,
    invite: {
      code,
      // Where a friend gets the app (APP_INVITE_URL); empty = the code alone is shared.
      link: /^https:\/\//.test(String(process.env.APP_INVITE_URL || "")) ? String(process.env.APP_INVITE_URL) : "",
      friendCredits: c.friend,
      yourCredits: c.referrer,
      joined,
      earned: Math.min(joined, c.maxReferrals) * c.referrer,
      canRedeem: await canRedeem(userId, c, u),
      needsNumber: !proven(u),
    },
    trial: await trialState(userId, c, u, wallet),
  };
}

/** For the owner: where people are between signing up and paying. */
async function funnel() {
  await migrate();
  const since = Date.now() - 30 * 86_400_000;
  const a = await one(
    `SELECT COUNT(*) FILTER (WHERE created_at > $1)::int AS signups30,
            COUNT(*) FILTER (WHERE created_at > $1 AND ${provenSql()})::int AS verified30
       FROM users`, [since]);
  const b = await one(
    `SELECT COUNT(DISTINCT user_id) FILTER (WHERE kind = 'spend')::int AS active30,
            COUNT(*) FILTER (WHERE ref LIKE 'trial-%')::int AS trials30,
            COUNT(*) FILTER (WHERE ref LIKE 'welcome-%')::int AS welcomes30
       FROM wallet_ledger WHERE at > $1`, [since]);
  const p = await one(
    `SELECT COUNT(*)::int AS buyers, COUNT(*) FILTER (WHERE n > 1)::int AS repeat
       FROM (SELECT user_id, COUNT(*) AS n FROM wallet_orders WHERE status = 'paid' GROUP BY user_id) t`);
  const r = await one("SELECT COUNT(*) FILTER (WHERE at > $1)::int AS referrals30, COUNT(*)::int AS referrals FROM referrals", [since]);
  return { signups30: a.signups30, verified30: a.verified30, active30: b.active30, trials30: b.trials30,
    welcomes30: b.welcomes30, buyers: p.buyers, repeatBuyers: p.repeat, referrals30: r.referrals30, referrals: r.referrals };
}

/**
 * Erasing an account: its code goes, and the record that IT was invited.
 * A friend's record keeps the bare id of the person who invited them (it
 * is the friend's row, and it stops the friend entering a second code).
 */
const USER_TABLES = [["referral_codes", "user_id"], ["referrals", "referred_id"], ["wallet_streaks", "user_id"]];

/** Today's coming-back gift, if it has not been given yet. */
async function daily(userId, now) {
  await migrate();
  return checkin(userId, await config(), await userRow(userId), now);
}

module.exports = { DEFAULTS, config, migrate, codeFor, welcome, redeem, startTrial, status, funnel, daily, giftFor, GrowthError, USER_TABLES,
  _phoneHash: phoneHash, _rebuildTrialMarks: rebuildTrialMarks };
