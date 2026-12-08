/**
 * OFFERS & SAVINGS (owner, 2026-12-06), signed in:
 *
 *   GET    /offers                 { consent, notice, offers, interests, topics }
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
const { tzFromReq } = require("../services/tz");

const NOTICE = {
  version: store.NOTICE_VERSION,
  title: "Personalised Offers",
  // What is said here is what the code does: store.js (off until turned
  // on), learn.js (what is learnt), affiliate/merchants.js trackedUrl (what
  // a network is handed). Change the code and this together, and the
  // version with them (store.NOTICE_VERSION).
  body:
    "Personalised Offers is off until you turn it on. While it is on, we learn what you are shopping for from " +
    "what you ask the assistant and add to your shopping list, and use it, with the birthdays you asked us to " +
    "remember, to pick Partner Offers for you. The matching happens on our servers. When you open an offer " +
    "through an affiliate network, the network receives the store's address and an anonymous click reference, " +
    "and nothing else: not your name, your number, your interests or what you were looking for. The store " +
    "you open sees what you do on its own site, as on any visit. We never use health, religion, money or " +
    "family details. You can delete any interest, and turning this off deletes them all straight away.",
  // The one-tap card on Home (engine.js action "opt_in").
  optIn: {
    title: "Offers Chosen for You",
    body: "Turn on Personalised Offers to see picks based on what you are shopping for.",
    button: "Turn On",
  },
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

router.get("/", wrap(async (req, res, uid) => {
  const [consent, result] = await Promise.all([
    store.consent(uid),
    engine.forUser(uid, { tzOffsetMin: tzFromReq(req) }),
  ]);
  res.json({
    consent: { personal: consent.personal, byDefault: consent.byDefault, decidedAt: consent.decidedAt },
    notice: NOTICE,
    offers: result.offers,
    interests: consent.personal ? await store.interests(uid) : [],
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
