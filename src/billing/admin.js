/**
 * THE WALLET — the owner's side (admin panel, /admin-panel/api/wallet).
 *   GET  /                 the switch, the tables, totals
 *   POST /mode {mode}      off | observe | enforce (wins over the .env)
 *   PUT  /tables/:name     replace "prices", "plans" or "packs"
 *   POST /grant            { userId, plan?, credits?, days?, note? }
 *   GET  /users/:id        one person's wallet and history
 */
const router = require("express").Router();
const store = require("./store");
const service = require("./service");

const wrap = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (e) {
    if (e instanceof service.BuyError) return res.status(400).json({ error: e.message });
    console.error("wallet admin:", e.message);
    res.status(500).json({ error: "The wallet request failed." });
  }
};

router.get("/", wrap(async (_req, res) => {
  const growth = require("./growth");
  const [mode, prices, plans, packs, totals, funnel, grow] = await Promise.all([
    service.mode(), service.table("prices"), service.table("plans"), service.table("packs"), store.totals(),
    growth.funnel(), growth.config()]);
  res.json({ mode, canSell: service.canSell(), prices, plans, packs, totals, funnel, growth: grow });
}));

/**
 * WHAT A CREDIT REALLY COSTS (owner, 2026-12-08): per UTC day, the credits
 * the wallet counted beside what ai_spend metered, so the ₹0.0285 a credit
 * figure can be corrected; and today's free pool (billing/pool.js).
 */
router.get("/economics", wrap(async (req, res) => {
  const days = Math.min(60, Math.max(1, Number(req.query.days) || 14));
  const db = require("../db");
  const pool = require("./pool");
  const usdInr = pool.cfg().usdInr;
  const since = Date.now() - (Date.now() % 86_400_000) - (days - 1) * 86_400_000;
  await require("../ops/spend").migrate(db.run);
  const [credits, cost] = await Promise.all([
    db.query(`SELECT (to_timestamp(at / 1000) AT TIME ZONE 'UTC')::date::text AS day, -SUM(credits)::bigint AS credits
                FROM wallet_ledger WHERE kind = 'spend' AND at >= $1 GROUP BY 1`, [since]),
    db.query(`SELECT (to_timestamp(at / 1000) AT TIME ZONE 'UTC')::date::text AS day, SUM(cost_usd)::float AS usd,
                     SUM(cost_usd) FILTER (WHERE user_id IS NOT NULL)::float AS user_usd
                FROM ai_spend WHERE at >= $1 GROUP BY 1`, [since]),
  ]);
  const byDay = new Map();
  for (const r of credits) byDay.set(r.day, { day: r.day, credits: Number(r.credits), costInr: 0, userCostInr: 0 });
  for (const r of cost) {
    const d = byDay.get(r.day) || { day: r.day, credits: 0, costInr: 0, userCostInr: 0 };
    d.costInr = Math.round((Number(r.usd) || 0) * usdInr * 100) / 100;
    d.userCostInr = Math.round((Number(r.user_usd) || 0) * usdInr * 100) / 100;
    byDay.set(r.day, d);
  }
  const rows = [...byDay.values()].sort((a, b) => (a.day < b.day ? 1 : -1)).map((d) => ({
    ...d,
    // What a credit really cost that day (users' AI cost only), in rupees.
    inrPerCredit: d.credits > 0 ? Math.round((d.userCostInr / d.credits) * 10000) / 10000 : null,
  }));
  const tot = rows.reduce((a, d) => ({ credits: a.credits + d.credits, cost: a.cost + d.userCostInr }), { credits: 0, cost: 0 });
  res.json({
    days, usdInr, assumedInrPerCredit: 0.0285,
    measuredInrPerCredit: tot.credits > 0 ? Math.round((tot.cost / tot.credits) * 10000) / 10000 : null,
    rows,
    pool: await pool.today(),
  });
}));

router.post("/mode", wrap(async (req, res) => {
  const mode = String(req.body?.mode || "");
  if (!service.MODES.has(mode)) return res.status(400).json({ error: "mode must be off, observe or enforce" });
  await store.setSetting("mode", mode);
  res.json({ mode });
}));

router.put("/tables/:name", wrap(async (req, res) => {
  const name = String(req.params.name);
  const v = req.body?.value;
  if (name === "prices") {
    if (!v || typeof v !== "object" || Array.isArray(v)) return res.status(400).json({ error: "prices must be an object" });
    for (const [k, n] of Object.entries(v)) {
      if (!(k in service.DEFAULTS.prices) || !(Number.isInteger(n) && n >= 0 && n <= 100000)) {
        return res.status(400).json({ error: `bad price for ${k}` });
      }
    }
  } else if (name === "plans" || name === "packs") {
    const ok = Array.isArray(v) && v.length > 0 && v.length <= 12 && v.every((x) => x && /^[a-z0-9_]{2,24}$/.test(x.id)
      && Number.isInteger(x.pricePaise) && x.pricePaise >= 0 && Number.isInteger(x.credits) && x.credits >= 0);
    if (!ok) return res.status(400).json({ error: `${name} must be a list of {id, pricePaise, credits}` });
    if (name === "plans" && !v.some((x) => x.id === "free")) return res.status(400).json({ error: "a free plan is required" });
  } else if (name === "growth") {
    const D = require("./growth").DEFAULTS;
    const ok = v && typeof v === "object" && !Array.isArray(v) && Object.entries(v).every(([k, n]) =>
      k in D && Number.isInteger(n) && n >= 0 && n <= 1_000_000);
    if (!ok) return res.status(400).json({ error: "growth must be whole numbers for known settings" });
    await store.setSetting(name, v);
    return res.json({ ok: true, value: await require("./growth").config() });
  } else return res.status(404).json({ error: "no such table" });
  await store.setSetting(name, v);
  res.json({ ok: true, value: await service.table(name) });
}));

router.post("/grant", wrap(async (req, res) => {
  const b = req.body || {};
  const userId = Number(b.userId);
  if (!(Number.isInteger(userId) && userId > 0) || !(await require("../db").one("SELECT id FROM users WHERE id = $1", [userId]))) {
    return res.status(400).json({ error: "no such user" });
  }
  const bal = await service.grant(userId, b);
  res.json({ plan: bal.plan.id, free: bal.free, monthly: bal.monthly, pack: bal.pack });
}));

router.get("/users/:id", wrap(async (req, res) => {
  const uid = Number(req.params.id);
  const bal = await service.balance(uid);
  res.json({ plan: bal.plan.id, periodEnd: Number(bal.w.period_end), free: bal.free, monthly: bal.monthly,
    pack: bal.pack, activity: await store.ledger(uid, 50) });
}));

module.exports = router;
