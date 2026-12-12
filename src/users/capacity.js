/**
 * THE CAPACITY GATE (2026-12-12, SCALING_PLAN stage 1).
 *
 * When the system is full, a NEW person joins a waitlist instead of every
 * sign-up failing later in a slow, broken first session. Existing accounts
 * are never touched: the gate runs only at the moment an account would be
 * created (email sign-up, first Google/Apple sign-in).
 *
 * "Full" is a daily cap on new accounts, in Indian days:
 *   SIGNUP_CAP_DAILY  new accounts a day; 0 or unset = no gate (default).
 * An invited email always gets in (admin panel: /admin-panel/api/waitlist).
 * Each day the cap resets, so a waiting person who tries again tomorrow
 * usually gets in; the oldest can also be invited by hand.
 *
 * Old app builds show the server's error text on a failed sign-in, so the
 * message below is all they need.
 */
const db = require("../db");

const FULL_MESSAGE =
  "MyAssistant is full for today. You are on the waitlist, and we will let you in as soon as there is room. Please try again tomorrow.";

class CapacityFull extends Error {
  constructor() {
    super(FULL_MESSAGE);
    this.code = "capacity_full";
    this.status = 503;
  }
}

let migrated = null;
function migrate() {
  migrated ||= db.query(`
    CREATE TABLE IF NOT EXISTS waitlist (
      id          BIGSERIAL PRIMARY KEY,
      email       TEXT NOT NULL UNIQUE,
      name        TEXT,
      provider    TEXT,
      tries       INT NOT NULL DEFAULT 1,
      created_at  BIGINT NOT NULL,
      last_try_at BIGINT NOT NULL,
      invited_at  BIGINT,
      joined_at   BIGINT
    )`).catch((e) => { migrated = null; throw e; });
  return migrated;
}

function dailyCap() {
  const n = Number(process.env.SIGNUP_CAP_DAILY);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** Start of today in India (UTC+5:30), in ms. */
function istDayStart(now = Date.now()) {
  const IST = 330 * 60_000;
  return Math.floor((now + IST) / 86_400_000) * 86_400_000 - IST;
}

const norm = (email) => String(email || "").trim().toLowerCase();

/**
 * Called just before an account is created. Resolves when it may be;
 * throws CapacityFull (and records the person on the waitlist) when not.
 */
async function admit({ email, name, provider } = {}, now = Date.now()) {
  const cap = dailyCap();
  if (!cap) return;
  await migrate();
  const e = norm(email);
  if (e) {
    const row = (await db.query("SELECT invited_at FROM waitlist WHERE email=$1", [e]))[0];
    if (row && row.invited_at) {
      await db.query("UPDATE waitlist SET joined_at=$2 WHERE email=$1", [e, now]);
      return;
    }
  }
  const today = (await db.query("SELECT COUNT(*)::int AS n FROM users WHERE created_at >= $1", [istDayStart(now)]))[0].n;
  if (today < cap) {
    if (e) await db.query("UPDATE waitlist SET joined_at=$2 WHERE email=$1 AND joined_at IS NULL", [e, now]);
    return;
  }
  if (e) {
    await db.query(
      `INSERT INTO waitlist (email,name,provider,created_at,last_try_at) VALUES ($1,$2,$3,$4,$4)
       ON CONFLICT (email) DO UPDATE SET tries = waitlist.tries + 1, last_try_at = $4,
         name = COALESCE(waitlist.name, EXCLUDED.name)`,
      [e, name ? String(name).slice(0, 100) : null, provider || null, now]
    );
  }
  throw new CapacityFull();
}

/** The waitlist, oldest first: who is waiting, who was invited. */
async function list({ limit = 200 } = {}) {
  await migrate();
  const rows = await db.query(
    `SELECT id, email, name, provider, tries, created_at, last_try_at, invited_at, joined_at
       FROM waitlist ORDER BY (joined_at IS NOT NULL), (invited_at IS NOT NULL), created_at LIMIT $1`,
    [Math.min(Math.max(Number(limit) || 200, 1), 1000)]
  );
  const waiting = (await db.query(
    "SELECT COUNT(*)::int AS n FROM waitlist WHERE invited_at IS NULL AND joined_at IS NULL"
  ))[0].n;
  return { cap: dailyCap(), waiting, rows };
}

/** Invites the [count] who have waited longest, or the given emails. */
async function invite({ count = 0, emails = [] } = {}, now = Date.now()) {
  await migrate();
  const list = [].concat(emails || []).map(norm).filter(Boolean);
  if (list.length) {
    const r = await db.query(
      "UPDATE waitlist SET invited_at=$2 WHERE email = ANY($1::text[]) AND invited_at IS NULL RETURNING email",
      [list, now]
    );
    return r.map((x) => x.email);
  }
  const n = Math.min(Math.max(Number(count) || 0, 0), 1000);
  if (!n) return [];
  const r = await db.query(
    `UPDATE waitlist SET invited_at=$2 WHERE id IN (
       SELECT id FROM waitlist WHERE invited_at IS NULL AND joined_at IS NULL ORDER BY created_at LIMIT $1)
     RETURNING email`,
    [n, now]
  );
  return r.map((x) => x.email);
}

module.exports = { admit, list, invite, migrate, CapacityFull, FULL_MESSAGE, dailyCap, istDayStart };
