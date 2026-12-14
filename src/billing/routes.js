/**
 * THE WALLET — what the phone calls.
 *   GET  /wallet            plan, credits in each pot, what things cost,
 *                           plans and packs on sale, recent activity
 *   POST /wallet/buy {sku}  start a recharge: returns the page to pay on
 *   POST /wallet/play {productId, purchaseToken}  a Google Play purchase:
 *                           checked with Google, credited once (play.js)
 *   POST /wallet/invite {code}  a new person enters a friend's invite code
 *   POST /wallet/trial      start the Professional plan's free trial
 *   GET  /wallet/orders     the user's payments (rupees, status)
 *   GET  /wallet/orders/:id one payment, asked while its page is open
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

// The user's payments, and one of them while its page is open (2026-12-14).
router.get("/orders", async (req, res) => {
  const uid = me(req);
  if (!uid) return res.status(401).json({ error: "sign in required" });
  try {
    res.json({ orders: await service.ordersFor(uid, 30) });
  } catch (e) {
    console.error("wallet: orders failed:", e.message);
    res.status(500).json({ error: "Unable to load your payments. Please try again." });
  }
});
router.get("/orders/:id(\\d+)", async (req, res) => {
  const uid = me(req);
  if (!uid) return res.status(401).json({ error: "sign in required" });
  try {
    const o = await service.orderStatus(uid, req.params.id);
    if (!o) return res.status(404).json({ error: "No such payment." });
    res.json(o);
  } catch (e) {
    console.error("wallet: order status failed:", e.message);
    res.status(500).json({ error: "Unable to check the payment. Please try again." });
  }
});

router.post("/play", async (req, res) => {
  const uid = me(req);
  if (!uid) return res.status(401).json({ error: "sign in required" });
  const play = require("./play");
  try {
    const r = await play.redeem(uid, req.body || {});
    res.json({ ok: true, credited: r.credited, repeat: r.repeat, name: r.item.name, wallet: await service.summary(uid) });
  } catch (e) {
    if (e instanceof play.PlayError) return res.status(e.status).json({ error: e.message, code: e.code });
    console.error("wallet: play purchase failed:", e.message);
    res.status(500).json({ error: "The purchase could not be confirmed. Please try again." });
  }
});

const growth = require("./growth");
const grow = (fn) => async (req, res) => {
  const uid = me(req);
  if (!uid) return res.status(401).json({ error: "sign in required" });
  try {
    if ((await service.mode()) === "off") return res.status(404).json({ error: "The wallet is not available yet." });
    const result = await fn(uid, req);
    res.json({ ok: true, ...result, wallet: await service.summary(uid) });
  } catch (e) {
    if (e instanceof growth.GrowthError) return res.status(e.status).json({ error: e.message, code: e.code });
    console.error("wallet: growth request failed:", e.message);
    res.status(500).json({ error: "That did not work. Please try again." });
  }
};

router.post("/invite", grow(async (uid, req) => {
  const r = await growth.redeem(uid, req.body?.code);
  if (r.referrerPaid) {
    service.notify(r.referrer, "A Friend Joined", "A friend joined with your invite code. Credits were added to your wallet.");
  }
  return { credits: r.friendCredits };
}));

router.post("/trial", grow((uid) => growth.startTrial(uid)));

module.exports = router;
