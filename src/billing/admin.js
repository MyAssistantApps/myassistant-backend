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
  const [mode, prices, plans, packs, totals] = await Promise.all([
    service.mode(), service.table("prices"), service.table("plans"), service.table("packs"), store.totals()]);
  res.json({ mode, canSell: service.canSell(), prices, plans, packs, totals });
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
