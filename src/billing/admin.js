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

/* Plans set by hand (owner, 2026-12-17): list, set, remove. */
router.get("/manual", wrap(async (_req, res) => {
  const all = await service.manualPlans();
  const ids = Object.keys(all).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  const rows = ids.length
    ? await require("../db").query("SELECT id, name, email, phone_number FROM users WHERE id = ANY($1::int[])", [ids])
    : [];
  const byId = new Map(rows.map((u) => [Number(u.id), u]));
  res.json({ users: ids.map((id) => ({ userId: id, ...all[String(id)],
    name: byId.get(id)?.name || null, email: byId.get(id)?.email || null, phone: byId.get(id)?.phone_number || null })) });
}));

router.put("/manual/:id", wrap(async (req, res) => {
  const userId = Number(req.params.id);
  if (!(Number.isInteger(userId) && userId > 0) || !(await require("../db").one("SELECT id FROM users WHERE id = $1", [userId]))) {
    return res.status(400).json({ error: "no such user" });
  }
  const b = req.body || {};
  const plan = String(b.plan || "").trim();
  if (!plan) return res.status(400).json({ error: "choose a plan" });
  const entry = await service.setManual(userId, { plan, unlimited: Boolean(b.unlimited), note: b.note });
  const bal = await service.balance(userId);
  res.json({ ok: true, manual: entry, plan: bal.plan.id, liveVoice: Boolean(bal.plan.liveVoice) });
}));

router.delete("/manual/:id", wrap(async (req, res) => {
  const userId = Number(req.params.id);
  if (!(Number.isInteger(userId) && userId > 0)) return res.status(400).json({ error: "no such user" });
  await service.setManual(userId, {});
  res.json({ ok: true });
}));

router.get("/users/:id", wrap(async (req, res) => {
  const uid = Number(req.params.id);
  const bal = await service.balance(uid);
  res.json({ plan: bal.plan.id, manual: bal.manual || null, periodEnd: Number(bal.w.period_end), free: bal.free, monthly: bal.monthly,
    pack: bal.pack, activity: await store.ledger(uid, 50) });
}));

module.exports = router;
