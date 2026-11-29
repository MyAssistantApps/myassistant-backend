/**
 * THE WALLET — what the phone calls.
 *   GET  /wallet            plan, credits in each pot, what things cost,
 *                           plans and packs on sale, recent activity
 *   POST /wallet/buy {sku}  start a recharge: returns the page to pay on
 */
const router = require("express").Router();
const service = require("./service");

const me = (req) => {
  const uid = Number(req.user?.sub);
  return Number.isInteger(uid) && uid > 0 ? uid : null;
};

router.get("/", async (req, res) => {
  const uid = me(req);
  if (!uid) return res.status(401).json({ error: "sign in required" });
  try {
    res.json(await service.summary(uid));
  } catch (e) {
    console.error("wallet: summary failed:", e.message);
    res.status(500).json({ error: "Unable to load your wallet. Please try again." });
  }
});

router.post("/buy", async (req, res) => {
  const uid = me(req);
  if (!uid) return res.status(401).json({ error: "sign in required" });
  try {
    res.json(await service.buy(uid, req.body?.sku));
  } catch (e) {
    if (e instanceof service.BuyError) return res.status(e.status).json({ error: e.message, code: e.code });
    console.error("wallet: buy failed:", e.message);
    res.status(500).json({ error: "Unable to start the recharge. Please try again." });
  }
});

module.exports = router;
