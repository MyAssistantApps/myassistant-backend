/**
 * THE FREE POOL (owner, 2026-12-08: "the company can never lose more than a
 * fixed floor, whatever users do").
 *
 * Each UTC day, everyone on the Free plan TOGETHER may cost us at most
 *
 *   max(FREE_POOL_FLOOR_INR_DAY, FREE_POOL_SHARE × net paid revenue of the
 *       last 30 days ÷ 30)
 *
 *   FREE_POOL_FLOOR_INR_DAY  default 100
 *   FREE_POOL_SHARE          default 0.30
 *   net revenue              paid wallet orders ÷ 1.18 (GST) minus the
 *                            gateway's fee on the gross: Razorpay 2.36 %,
 *                            Google Play 15 % (FREE_POOL_FEE_RAZORPAY,
 *                            FREE_POOL_FEE_PLAY)
 *   cost                     what ai_spend metered for those users today,
 *                            in rupees at USD_INR (default 88)
 *
 * When it is used up, Free users are refused (402) with words the app shows:
 * "Today's free answers are used up. Upgrade, or come back tomorrow."
 * Paying users (a paid plan that has not ended, the trial included, or
 * bought credits) are never stopped by it. It works with the wallet's mode:
 *   off      not counted (the wallet is not running; nobody has a plan)
 *   observe  counted and shown in the admin panel, never refuses
 *   enforce  refuses
 * The per-user and whole-server dollar brakes (ops/budget.js) stay on
 * outside it as a safety net.
 */
const CACHE_MS = 30_000;
const DAY_MS = 86_400_000;
const MESSAGE = "Today's free answers are used up. Upgrade, or come back tomorrow.";

function num(name, dflt) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === "") return dflt;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

const cfg = () => ({
  floorInr: num("FREE_POOL_FLOOR_INR_DAY", 100),
  share: num("FREE_POOL_SHARE", 0.3),
  usdInr: num("USD_INR", 88),
  gst: 1.18,
  fees: { razorpay: num("FREE_POOL_FEE_RAZORPAY", 0.0236), play: num("FREE_POOL_FEE_PLAY", 0.15) },
});

const db = () => require("../db");
const dayStart = (now) => now - (now % DAY_MS);

/** Paid rupees of the last 30 days, gross and net (after GST and fees). */
async function revenue30(now = Date.now()) {
  await require("./store").migrate();
  const rows = await db().query(
    `SELECT provider, COALESCE(SUM(amount_paise),0)::bigint AS paise
       FROM wallet_orders WHERE status = 'paid' AND paid_at >= $1 GROUP BY provider`, [now - 30 * DAY_MS]);
  const c = cfg();
  let gross = 0;
  let net = 0;
  for (const r of rows) {
    const g = Number(r.paise) / 100;
    const fee = c.fees[r.provider] ?? c.fees.razorpay;
    gross += g;
    net += g / c.gst - g * fee;
  }
  return { grossInr: round(gross), netInr: round(Math.max(0, net)) };
}

const round = (x) => Math.round(x * 100) / 100;

/** SQL: this user pays (a running paid plan, or bought credits left). */
const PAYING = `
  EXISTS (SELECT 1 FROM wallets w WHERE w.user_id = s.user_id AND (
    (w.plan <> 'free' AND w.period_end > $2)
    OR (w.pack_left > 0 AND EXISTS (SELECT 1 FROM wallet_orders o WHERE o.user_id = w.user_id AND o.status = 'paid'))))`;

/** Today's cap and what Free users have cost so far, in rupees. */
async function today(now = Date.now()) {
  const c = cfg();
  const rev = await revenue30(now);
  const capInr = round(Math.max(c.floorInr, (c.share * rev.netInr) / 30));
  await require("./store").migrate();
  const r = await db().one(
    `SELECT COALESCE(SUM(s.cost_usd),0)::float AS usd, COUNT(DISTINCT s.user_id)::int AS users
       FROM ai_spend s WHERE s.at >= $1 AND s.user_id IS NOT NULL AND NOT ${PAYING}`, [dayStart(now), now]);
  const usedInr = round((Number(r && r.usd) || 0) * c.usdInr);
  return { capInr, usedInr, leftInr: round(Math.max(0, capInr - usedInr)), freeUsersToday: Number(r && r.users) || 0,
    revenue30: rev, floorInr: c.floorInr, share: c.share, usdInr: c.usdInr };
}

let cache = null;
async function todayCached(now) {
  if (cache && cache.day === dayStart(now) && now - cache.at < CACHE_MS) return cache.value;
  const value = await today(now);
  cache = { at: now, day: dayStart(now), value };
  return value;
}

const payingCache = new Map();
async function paying(uid, now) {
  const hit = payingCache.get(uid);
  if (hit && now - hit.at < CACHE_MS) return hit.value;
  const r = await db().one(`SELECT ${PAYING.replace(/s\.user_id/g, "$1::int")} AS paying`, [uid, now]);
  const value = Boolean(r && r.paying);
  if (payingCache.size > 20000) payingCache.clear();
  payingCache.set(uid, { at: now, value });
  return value;
}

class PoolError extends Error {
  constructor() {
    super(MESSAGE);
    this.name = "PoolError";
    this.status = 402;
    this.code = "budget_exceeded";
    this.scope = "free_pool";
  }
}

const observed = new Map(); // day -> true: "would have refused" logged once a day

/**
 * Throws PoolError when a Free user must not start a paid AI call now.
 * Availability first: if anything here fails, the call is allowed.
 */
async function check(userId, { now = Date.now() } = {}) {
  const uid = Number(userId);
  if (!Number.isInteger(uid) || uid <= 0) return;
  let mode;
  try { mode = await require("./service").mode(); } catch (_) { return; }
  if (mode === "off") return;
  let t;
  try {
    if (await paying(uid, now)) return;
    t = await todayCached(now);
  } catch (e) {
    console.warn("[free-pool] could not read today's use — allowing:", e && e.message);
    return;
  }
  if (t.usedInr < t.capInr) return;
  if (mode !== "enforce") {
    if (!observed.get(dayStart(now))) {
      observed.set(dayStart(now), true);
      console.warn(`[free-pool] used up (₹${t.usedInr} of ₹${t.capInr}); observe mode, not refusing`);
    }
    return;
  }
  throw new PoolError();
}

module.exports = { check, today, revenue30, PoolError, MESSAGE, cfg, _reset() { cache = null; payingCache.clear(); observed.clear(); } };
