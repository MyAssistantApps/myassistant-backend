/**
 * ─────────────────────────────────────────────────────────────────────────
 *  THE WALLET (owner, 2026-11-28: "credits for the month, and they can
 *  recharge and buy extra credits if they need it").
 *
 *  A person has three pots of credits, spent in this order:
 *    1. FREE    today's free allowance — refilled each India day, never saved
 *    2. MONTHLY what their plan grants — lapses when the plan period ends
 *    3. PACK    credits they bought — never lapse
 *
 *  wallets holds the pots (one row a user); wallet_ledger is every grant,
 *  purchase and spend, so a balance can always be explained; wallet_orders
 *  is every recharge started, paid or not. Every change to a pot is ONE
 *  SQL statement on the user's row, so two requests at once cannot spend
 *  the same credit.
 *
 *  Credits are whole numbers. Rupees are in paise.
 *  Privacy: wallets and wallet_ledger are erased with the account;
 *  wallet_orders is a record of money received and is kept (NOT_PERSONAL).
 * ─────────────────────────────────────────────────────────────────────────
 */
const { query, one, run, tx } = require("../db");

let migrated = null;
function migrate() {
  if (!migrated) {
    migrated = run(`
      CREATE TABLE IF NOT EXISTS wallets (
        user_id      INTEGER PRIMARY KEY,
        plan         TEXT   NOT NULL DEFAULT 'free',
        period_end   BIGINT NOT NULL DEFAULT 0,
        monthly_left INTEGER NOT NULL DEFAULT 0,
        pack_left    INTEGER NOT NULL DEFAULT 0,
        free_day     TEXT   NOT NULL DEFAULT '',
        free_used    INTEGER NOT NULL DEFAULT 0,
        updated_at   BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS wallet_ledger (
        id       BIGSERIAL PRIMARY KEY,
        user_id  INTEGER NOT NULL,
        at       BIGINT  NOT NULL,
        kind     TEXT    NOT NULL,
        credits  INTEGER NOT NULL,
        what     TEXT    NOT NULL DEFAULT '',
        ref      TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_wledger_user ON wallet_ledger(user_id, id DESC);
      -- A grant or purchase with a reference is applied once, whatever retries.
      CREATE UNIQUE INDEX IF NOT EXISTS idx_wledger_ref ON wallet_ledger(ref) WHERE ref IS NOT NULL;
      CREATE TABLE IF NOT EXISTS wallet_orders (
        id           BIGSERIAL PRIMARY KEY,
        user_id      INTEGER NOT NULL,
        sku          TEXT    NOT NULL,
        amount_paise BIGINT  NOT NULL,
        provider     TEXT    NOT NULL DEFAULT 'razorpay',
        provider_id  TEXT    NOT NULL DEFAULT '',
        payment_id   TEXT    NOT NULL DEFAULT '',
        url          TEXT    NOT NULL DEFAULT '',
        status       TEXT    NOT NULL DEFAULT 'created',
        created_at   BIGINT  NOT NULL,
        paid_at      BIGINT  NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_worders_user ON wallet_orders(user_id, id DESC);
      -- Paise refunded so far: refunds come one at a time (2026-12-14).
      ALTER TABLE wallet_orders ADD COLUMN IF NOT EXISTS refunded_paise BIGINT NOT NULL DEFAULT 0;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_worders_provider ON wallet_orders(provider, provider_id) WHERE provider_id <> '';
      CREATE TABLE IF NOT EXISTS billing_settings (
        key TEXT PRIMARY KEY, value JSONB NOT NULL, updated_at BIGINT NOT NULL
      );
    `).catch((e) => { migrated = null; throw e; });
  }
  return migrated;
}

/** YYYY-MM-DD in India: the free allowance turns over at Indian midnight. */
function indiaDay(now = Date.now()) {
  return new Date(now + 5.5 * 3600_000).toISOString().slice(0, 10);
}

async function ensure(userId) {
  await migrate();
  await run(
    "INSERT INTO wallets (user_id, updated_at) VALUES ($1,$2) ON CONFLICT (user_id) DO NOTHING",
    [Number(userId), Date.now()]);
}

/** The row as it stands now: a lapsed plan is free, a new day's allowance is whole. */
async function get(userId, now = Date.now()) {
  await ensure(userId);
  // A plan whose period is over: the monthly pot lapses, the plan is free.
  await run(
    `UPDATE wallets SET plan = 'free', monthly_left = 0, period_end = 0, updated_at = $2
      WHERE user_id = $1 AND plan <> 'free' AND period_end > 0 AND period_end <= $2`,
    [Number(userId), now]);
  await run(
    "UPDATE wallets SET free_day = $2, free_used = 0 WHERE user_id = $1 AND free_day <> $2",
    [Number(userId), indiaDay(now)]);
  return one("SELECT * FROM wallets WHERE user_id = $1", [Number(userId)]);
}

async function note(c, userId, kind, credits, what, ref = null) {
  await c.query(
    "INSERT INTO wallet_ledger (user_id, at, kind, credits, what, ref) VALUES ($1,$2,$3,$4,$5,$6)",
    [Number(userId), Date.now(), kind, Math.round(credits), String(what || "").slice(0, 120), ref]);
}

/**
 * Takes [credits] from the pots, free first. Returns what was taken from
 * each, and `short` — how many could not be covered. With `partial: false`
 * nothing is taken unless all of it can be.
 */
async function spend(userId, credits, { what = "", freeDaily = 0, partial = true, now = Date.now() } = {}) {
  const want = Math.max(0, Math.round(Number(credits) || 0));
  if (!want) return { taken: 0, short: 0, free: 0, monthly: 0, pack: 0 };
  await get(userId, now);
  return tx(async (c) => {
    const w = (await c.query("SELECT * FROM wallets WHERE user_id = $1 FOR UPDATE", [Number(userId)])).rows[0];
    const freeLeft = Math.max(0, freeDaily - Number(w.free_used));
    const total = freeLeft + Number(w.monthly_left) + Number(w.pack_left);
    if (!partial && total < want) return { taken: 0, short: want, free: 0, monthly: 0, pack: 0 };
    let left = want;
    const free = Math.min(left, freeLeft); left -= free;
    const monthly = Math.min(left, Number(w.monthly_left)); left -= monthly;
    const pack = Math.min(left, Number(w.pack_left)); left -= pack;
    const taken = free + monthly + pack;
    if (taken) {
      await c.query(
        `UPDATE wallets SET free_used = free_used + $2, monthly_left = monthly_left - $3,
                pack_left = pack_left - $4, updated_at = $5 WHERE user_id = $1`,
        [Number(userId), free, monthly, pack, now]);
      await note(c, userId, "spend", -taken, what);
    }
    return { taken, short: left, free, monthly, pack };
  });
}

/** Adds bought credits. With [ref], the same purchase is added once. */
async function addPack(userId, credits, { what = "", ref = null } = {}) {
  await ensure(userId);
  return tx(async (c) => {
    if (ref) {
      const done = (await c.query("SELECT 1 FROM wallet_ledger WHERE ref = $1", [ref])).rows[0];
      if (done) return false;
    }
    await c.query("UPDATE wallets SET pack_left = pack_left + $2, updated_at = $3 WHERE user_id = $1",
      [Number(userId), Math.round(credits), Date.now()]);
    await note(c, userId, "purchase", credits, what, ref);
    return true;
  });
}

/** Starts (or renews) a plan: its credits for [days], replacing what was left of the last month. */
async function setPlan(userId, plan, credits, { days = 30, what = "", ref = null, now = Date.now() } = {}) {
  await ensure(userId);
  return tx(async (c) => {
    if (ref) {
      const done = (await c.query("SELECT 1 FROM wallet_ledger WHERE ref = $1", [ref])).rows[0];
      if (done) return false;
    }
    await c.query(
      `UPDATE wallets SET plan = $2, monthly_left = $3, period_end = $4, updated_at = $5 WHERE user_id = $1`,
      [Number(userId), plan, Math.round(credits), plan === "free" ? 0 : now + days * 86_400_000, now]);
    await note(c, userId, "grant", credits, what || `${plan} plan`, ref);
    return true;
  });
}

async function ledger(userId, limit = 30) {
  await migrate();
  return query("SELECT id, at, kind, credits, what FROM wallet_ledger WHERE user_id = $1 ORDER BY id DESC LIMIT $2",
    [Number(userId), Math.max(1, Math.min(100, limit))]);
}

/* ---------------- orders ---------------- */
async function createOrder({ userId, sku, amountPaise }) {
  await migrate();
  return one(
    `INSERT INTO wallet_orders (user_id, sku, amount_paise, created_at) VALUES ($1,$2,$3,$4) RETURNING *`,
    [Number(userId), sku, Math.round(amountPaise), Date.now()]);
}
async function attachOrder(id, { providerId, url }) {
  return one("UPDATE wallet_orders SET provider_id = $2, url = $3 WHERE id = $1 RETURNING *", [Number(id), providerId, url]);
}
async function failOrder(id) {
  await run("UPDATE wallet_orders SET status = 'failed' WHERE id = $1 AND status = 'created'", [Number(id)]);
}
/** Claims a paid order exactly once; null when it was already paid or is not ours. */
async function claimPaid(providerId, paymentId) {
  await migrate();
  return one(
    `UPDATE wallet_orders SET status = 'paid', payment_id = $2, paid_at = $3
      WHERE provider = 'razorpay' AND provider_id = $1 AND status = 'created' RETURNING *`,
    [String(providerId), String(paymentId || ""), Date.now()]);
}
/** A Google Play purchase, recorded as paid exactly once (null if it already was). */
async function claimPlayOrder({ userId, sku, amountPaise, token, orderId }) {
  await migrate();
  const t = Date.now();
  return one(
    `INSERT INTO wallet_orders (user_id, sku, amount_paise, provider, provider_id, payment_id, status, created_at, paid_at)
     VALUES ($1,$2,$3,'play',$4,$5,'paid',$6,$6)
     ON CONFLICT (provider, provider_id) WHERE provider_id <> '' DO NOTHING RETURNING *`,
    [Number(userId), sku, Math.round(amountPaise), String(token), String(orderId || ""), t]);
}
async function orderByToken(provider, token) {
  await migrate();
  return one("SELECT * FROM wallet_orders WHERE provider = $1 AND provider_id = $2", [provider, String(token)]);
}
/** Undoes a claim whose credits could not be added, so a retry can add them. */
async function unclaimOrder(id) {
  await run("DELETE FROM wallet_orders WHERE id = $1 AND provider = 'play'", [Number(id)]);
}
async function orderByProvider(providerId) {
  await migrate();
  return one("SELECT * FROM wallet_orders WHERE provider = 'razorpay' AND provider_id = $1", [String(providerId)]);
}

/** A payment page that expired or was cancelled unpaid: the order is closed (2026-12-14). */
async function expireOrder(providerId) {
  await migrate();
  return one(
    `UPDATE wallet_orders SET status = 'expired'
      WHERE provider = 'razorpay' AND provider_id = $1 AND status = 'created' RETURNING *`,
    [String(providerId)]);
}
async function orderByPayment(paymentId) {
  await migrate();
  return one("SELECT * FROM wallet_orders WHERE provider = 'razorpay' AND payment_id = $1 AND payment_id <> ''", [String(paymentId)]);
}

/**
 * A refund (2026-12-14): the credits it paid for are taken back, once per
 * refund id. A pack's from what is left of bought credits; a plan's from
 * its month, and a full refund ends the plan. Never below zero: credits
 * already used stay used. Returns the credits taken, or null if done before.
 */
async function reverseOrder(order, { credits, kind, paise, ref, what }) {
  await migrate();
  return tx(async (c) => {
    if ((await c.query("SELECT 1 FROM wallet_ledger WHERE ref = $1", [ref])).rows[0]) return null;
    const uid = Number(order.user_id);
    const o = (await c.query("UPDATE wallet_orders SET refunded_paise = LEAST(amount_paise, refunded_paise + $2) WHERE id = $1 RETURNING *",
      [order.id, Math.round(paise)])).rows[0];
    const full = Number(o.refunded_paise) >= Number(o.amount_paise);
    const w = (await c.query("SELECT * FROM wallets WHERE user_id = $1 FOR UPDATE", [uid])).rows[0];
    let taken = 0;
    if (w && kind === "pack") {
      taken = Math.min(Math.round(credits), Number(w.pack_left));
      await c.query("UPDATE wallets SET pack_left = pack_left - $2, updated_at = $3 WHERE user_id = $1", [uid, taken, Date.now()]);
    } else if (w && kind === "plan") {
      taken = Math.min(Math.round(credits), Number(w.monthly_left));
      if (full && w.plan === order.sku) {
        await c.query("UPDATE wallets SET plan = 'free', monthly_left = 0, period_end = 0, updated_at = $2 WHERE user_id = $1", [uid, Date.now()]);
        taken = Number(w.monthly_left);
      } else {
        await c.query("UPDATE wallets SET monthly_left = monthly_left - $2, updated_at = $3 WHERE user_id = $1", [uid, taken, Date.now()]);
      }
    }
    await note(c, uid, "refund", -taken, what, ref);
    await c.query("UPDATE wallet_orders SET status = $2 WHERE id = $1", [order.id, full ? "refunded" : "part_refunded"]);
    return { taken, full };
  });
}

/** The user's own payments, newest first (the Wallet's Payments list). */
async function ordersOf(userId, limit = 20) {
  await migrate();
  return query(
    `SELECT id, sku, amount_paise, refunded_paise, provider, status, created_at, paid_at FROM wallet_orders
      WHERE user_id = $1 AND status <> 'failed' ORDER BY id DESC LIMIT $2`,
    [Number(userId), Math.max(1, Math.min(50, limit))]);
}
async function orderOf(userId, id) {
  await migrate();
  return one(
    "SELECT id, sku, amount_paise, refunded_paise, provider, status, created_at, paid_at FROM wallet_orders WHERE id = $1 AND user_id = $2",
    [Number(id), Number(userId)]);
}

/* ---------------- settings the owner changes without a deploy ---------------- */
let cache = { at: 0, map: new Map() };
async function settings(force = false) {
  if (!force && Date.now() - cache.at < 15_000) return cache.map;
  try {
    await migrate();
    const rows = await query("SELECT key, value FROM billing_settings");
    cache = { at: Date.now(), map: new Map(rows.map((r) => [r.key, r.value])) };
  } catch (_) { cache.at = Date.now(); }
  return cache.map;
}
async function setSetting(key, value) {
  await migrate();
  await run(
    `INSERT INTO billing_settings (key, value, updated_at) VALUES ($1,$2,$3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    [String(key), JSON.stringify(value), Date.now()]);
  cache.at = 0;
}

async function totals() {
  await migrate();
  const o = await one(
    `SELECT COUNT(*) FILTER (WHERE status='paid')::int AS paid,
            COALESCE(SUM(amount_paise) FILTER (WHERE status='paid'),0)::bigint AS revenue,
            COUNT(*) FILTER (WHERE status='created')::int AS open FROM wallet_orders`);
  const w = await one(
    `SELECT COUNT(*) FILTER (WHERE plan <> 'free')::int AS subscribers,
            COALESCE(SUM(monthly_left),0)::bigint AS monthly, COALESCE(SUM(pack_left),0)::bigint AS pack FROM wallets`);
  const s = await one(
    `SELECT COALESCE(-SUM(credits) FILTER (WHERE kind='spend' AND at > $1),0)::bigint AS spent30 FROM wallet_ledger`,
    [Date.now() - 30 * 86_400_000]);
  return { paidOrders: o.paid, revenuePaise: Number(o.revenue), openOrders: o.open, subscribers: w.subscribers,
    monthlyOutstanding: Number(w.monthly), packOutstanding: Number(w.pack), spent30d: Number(s.spent30) };
}

module.exports = {
  migrate, indiaDay, get, spend, addPack, setPlan, ledger,
  createOrder, attachOrder, failOrder, claimPaid, orderByProvider,
  claimPlayOrder, orderByToken, unclaimOrder,
  expireOrder, orderByPayment, reverseOrder, ordersOf, orderOf,
  settings, setSetting, totals,
  USER_TABLES: [["wallets", "user_id"], ["wallet_ledger", "user_id"]],
};
