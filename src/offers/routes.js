/**
 * OFFERS & SAVINGS (owner, 2026-12-06), signed in:
 *
 *   GET    /offers                 { consent, notice, guide, offers, topics }
 *   PUT    /offers/consent         { on, noticeVersion, source } → consent
 *   GET    /offers/interests       { interests } — "What We Know About You"
 *   POST   /offers/interests       { topic, detail? } → { interest }
 *   DELETE /offers/interests/:id   one
 *   DELETE /offers/interests       all
 *
 * The notice text the user agrees to is served from here, so the words they
 * saw are the words recorded against `noticeVersion`.
 */
const router = require("express").Router();
const store = require("./store");
const engine = require("./engine");
const { guide } = require("./guide");
const { tzFromReq } = require("../services/tz");

const NOTICE = {
  version: store.NOTICE_VERSION,
  title: "Personalised Offers",
  body:
    "When this is on, we use the interests you add here, and the birthdays and anniversaries you have asked the " +
    "assistant to remember, to pick Partner Offers for you. The matching happens on our servers. Stores and " +
    "affiliate networks never receive your name, number or interests, only an anonymous click reference when " +
    "you open an offer. We never use health, religion, money or family details for offers. You can see and " +
    "delete everything we use under What We Know About You, and turning this off deletes your interests " +
    "straight away.",
};

const uidOf = (req) => Number(req.user?.sub);
const wrap = (fn) => async (req, res) => {
  const uid = uidOf(req);
  if (!(uid > 0)) return res.status(401).json({ error: "Please sign in." });
  try {
    await fn(req, res, uid);
  } catch (e) {
    if (e instanceof store.InterestError) return res.status(409).json({ error: e.message });
    console.error("offers:", e.message);
    res.status(500).json({ error: "Offers could not be loaded. Please try again." });
  }
};

/** Changes per user per minute: a loop must not flood consent events. */
const changes = new Map();
function throttled(uid) {
  const now = Date.now();
  if (changes.size > 1000) changes.clear();
  const list = (changes.get(uid) || []).filter((t) => now - t < 60_000);
  changes.set(uid, list);
  if (list.length >= 10) return true;
  list.push(now);
  return false;
}

async function walletOn() {
  try {
    return (await require("../billing/service").mode()) !== "off";
  } catch (_) {
    return false;
  }
}

router.get("/", wrap(async (req, res, uid) => {
  const [consent, result, wallet] = await Promise.all([
    store.consent(uid),
    engine.forUser(uid, { tzOffsetMin: tzFromReq(req) }),
    walletOn(),
  ]);
  res.json({
    consent: { personal: consent.personal, decidedAt: consent.decidedAt },
    notice: NOTICE,
    guide: guide({ cashbackOn: require("../cashback/service").cfg.on(), walletOn: wallet }),
    offers: result.offers,
    topics: Object.entries(store.TOPICS).map(([id, t]) => ({ id, name: t.name })),
  });
}));

router.put("/consent", wrap(async (req, res, uid) => {
  const b = req.body || {};
  if (typeof b.on !== "boolean") return res.status(400).json({ error: "on must be true or false" });
  if (!store.NOTICE_VERSIONS.has(String(b.noticeVersion || ""))) {
    return res.status(400).json({ error: "unknown notice version" });
  }
  const source = store.SOURCES.has(String(b.source || "")) ? String(b.source) : "offers_screen";
  if (throttled(uid)) return res.status(429).json({ error: "Too many changes. Please wait a minute." });
  const appBuild = Number(req.get("x-app-build") || 0) || 0;
  const out = await store.setConsent(uid, b.on, { source, noticeVersion: b.noticeVersion, appBuild });
  res.json({ personal: out.personal, decidedAt: out.decidedAt, removed: out.removed });
}));

router.get("/interests", wrap(async (_req, res, uid) => {
  res.json({ interests: await store.interests(uid) });
}));

router.post("/interests", wrap(async (req, res, uid) => {
  const b = req.body || {};
  const interest = await store.addInterest(uid, { topic: b.topic, detail: b.detail, source: "you" });
  res.json({ interest });
}));

router.delete("/interests/:id", wrap(async (req, res, uid) => {
  const ok = await store.removeInterest(uid, req.params.id);
  if (!ok) return res.status(404).json({ error: "That interest was not found." });
  res.json({ ok: true });
}));

router.delete("/interests", wrap(async (_req, res, uid) => {
  res.json({ ok: true, removed: await store.clearInterests(uid) });
}));

module.exports = router;
module.exports.NOTICE = NOTICE;
