/**
 * SPONSORED LISTINGS — the owner's side (routes/admin_web.js mounts this
 * at /admin-panel/api/sponsored, behind the panel's sign-in).
 *
 *   GET  /            { sponsored: [{ slug, displayName, persona, city, sponsoredUntil }] }
 *   POST /:slug       { days }  start or extend a paid placement; days 0 ends it
 *
 * A sponsored listing appears first (at most two) in "Professionals near
 * you" when it matches the search and is within range, always marked
 * Sponsored in the app. Its owner's data is not shared with anyone.
 */
const router = require("express").Router();
const listings = require("../listings/store");

router.get("/", async (_req, res) => {
  try {
    res.json({ sponsored: await listings.listSponsored() });
  } catch (e) {
    console.error("sponsored admin:", e.message);
    res.status(500).json({ error: "Sponsored listings could not be loaded." });
  }
});

router.post("/:slug", async (req, res) => {
  const days = Number(req.body?.days);
  if (!Number.isFinite(days) || days < 0 || days > 366) {
    return res.status(400).json({ error: "days must be between 0 and 366" });
  }
  try {
    const out = await listings.setSponsored(req.params.slug, days);
    if (!out) return res.status(404).json({ error: "No listing has that address." });
    res.json(out);
  } catch (e) {
    console.error("sponsored admin:", e.message);
    res.status(500).json({ error: "The placement could not be saved." });
  }
});

module.exports = router;
