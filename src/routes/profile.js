/**
 * PROFILE — the signed-in user's profile and assistant settings.
 *
 * GET    /profile                 user + remembered facts
 * GET    /profile/full            profile incl. assistant identity (Settings)
 * PUT    /profile/details         structured onboarding fields
 * GET    /profile/notifications   which optional notifications arrive
 * PUT    /profile/notifications   { id, on }
 * POST   /profile/profession/resolve  free-text profession -> workspace
 * PUT    /profile/assistant       assistant name / gender / voice / style
 * GET|POST|DELETE /profile/instructions   standing rules
 * GET|DELETE      /profile/memories       remembered facts
 * POST            /profile/memories/:id/confirm  an unconfirmed fact becomes the owner's
 */
const router = require("express").Router();
const db = require("../db");
const memory = require("../agents/memory");

function uidOf(req) {
  const id = Number(req.user?.sub);
  return Number.isInteger(id) && id > 0 ? id : null;
}

router.get("/", async (req, res) => {
  const uid = uidOf(req);
  if (!uid) return res.status(401).json({ error: "sign in required" });
  try {
    const user = await db.findById(uid);
    const memories = await memory.listMemories(uid);
    res.json({
      user: user ? db.publicUser(user) : null,
      memories: memories.map((m) => m.fact),
    });
  } catch (e) {
    res.status(500).json({ error: "could not load profile" });
  }
});


// ---- Phase: onboarding + assistant personalization (§3/§4/§28) ----
const userCtx = require("../users/context");
const uidOf2 = (req) => Number(req.user?.sub);

// Full profile incl. assistant identity, for Settings.
router.get("/full", async (req, res) => {
  const uid = uidOf2(req);
  if (!uid) return res.status(401).json({ error: "sign in" });
  const p = await userCtx.getProfile(uid);
  res.json(p || {});
});

// Structured onboarding fields (all optional — skippable, §3).
router.put("/details", async (req, res) => {
  const uid = uidOf2(req);
  if (!uid) return res.status(401).json({ error: "sign in" });
  const p = await userCtx.updateProfile(uid, req.body || {});
  // No longer a doctor/advocate/business? Their public page comes down.
  if (req.body && req.body.persona !== undefined) {
    const now = await require("../users/persona").personaOf(uid).catch(() => null);
    if (now !== null) await require("../listings/store").unpublishIfNotPro(uid, now).catch(() => {});
  }
  res.json(p);
});

// Which optional notifications arrive (users/notifyPrefs.js, 2026-12-14).
router.get("/notifications", async (req, res) => {
  const uid = uidOf2(req);
  if (!uid) return res.status(401).json({ error: "sign in" });
  const p = await require("../users/notifyPrefs").get(uid);
  if (!p) return res.status(404).json({ error: "No such account." });
  res.json(p);
});
router.put("/notifications", async (req, res) => {
  const uid = uidOf2(req);
  if (!uid) return res.status(401).json({ error: "sign in" });
  const { id, on } = req.body || {};
  if (typeof on !== "boolean") return res.status(400).json({ error: "on must be true or false" });
  try {
    res.json(await require("../users/notifyPrefs").set(uid, String(id || ""), on));
  } catch (e) {
    res.status(e.status || 500).json({ error: e.status ? e.message : "Unable to save the setting. Please try again." });
  }
});

// "What do you do?" in the user's own words → the workspace it maps to.
// Read-only: the app shows the answer and saves it with PUT /details.
router.post("/profession/resolve", async (req, res) => {
  const uid = uidOf2(req);
  if (!uid) return res.status(401).json({ error: "sign in" });
  const text = String(req.body?.text ?? "");
  if (!text.trim()) return res.status(400).json({ error: "text required" });
  const out = await require("../users/professionResolve").resolveProfession(text);
  res.json(out);
});

// Assistant identity (name/gender/voice/style).
router.put("/assistant", async (req, res) => {
  const uid = uidOf2(req);
  if (!uid) return res.status(401).json({ error: "sign in" });
  const body = req.body || {};

  // A FEMALE VOICE MAY NOT CARRY A MALE NAME, OR THE REVERSE (his rule,
  // 2026-09-20). Checked on EVERY save, against whichever half is not
  // being changed — setting just the name must be judged against the
  // voice already stored, and vice versa.
  try {
    const current = (await userCtx.getProfile(uid))?.assistant || {};
    const name = body.name !== undefined && body.name !== ""
      ? body.name : current.name;
    let voice = body.voice !== undefined && body.voice !== ""
      ? body.voice : current.voice;
    if (voice === "default") voice = "";
    const verdict = await require("../users/voiceGender").check(name, voice);
    if (!verdict.ok) {
      return res.status(409).json({
        error: "voice_name_mismatch",
        message: verdict.message,
        nameGender: verdict.nameGender,
        voiceGender: verdict.voiceGender,
      });
    }
  } catch (e) {
    // The check must never be the reason a setting cannot be saved.
    console.warn("voice/name check skipped:", e.message);
  }

  const a = await userCtx.setAssistantProfile(uid, body);
  res.json({ assistant: a });
});

// Standing rules management for Settings.
router.get("/instructions", async (req, res) => {
  const uid = uidOf2(req);
  if (!uid) return res.status(401).json({ error: "sign in" });
  res.json({ instructions: await userCtx.listInstructions(uid) });
});
router.post("/instructions", async (req, res) => {
  const uid = uidOf2(req);
  if (!uid) return res.status(401).json({ error: "sign in" });
  const r = await userCtx.addInstruction(uid, req.body?.instruction);
  res.status(201).json({ instruction: r });
});
router.delete("/instructions/:id", async (req, res) => {
  const uid = uidOf2(req);
  if (!uid) return res.status(401).json({ error: "sign in" });
  // Settings' Delete removes the rule, as the privacy policy says a
  // deleted item is "removed immediately" — not kept inactive, in the
  // database and the data export (audit, 2026-09-27).
  await require("../db").run(
    `DELETE FROM user_instructions WHERE user_id=$1 AND id=$2`,
    [uid, Number(req.params.id)]
  );
  res.json({ ok: true });
});

// ---- WHAT I REMEMBER (2026-10-19) ----
// The You tab's Memory page: everything the assistant has learned about
// the signed-in user (the same rows memoryBlock puts in every prompt),
// and a way to remove any one. Standing rules stay on /instructions.
router.get("/memories", async (req, res) => {
  const uid = uidOf(req);
  if (!uid) return res.status(401).json({ error: "sign in required" });
  try {
    const rows = await memory.listMemories(uid);
    res.json({
      memories: rows.map((r) => ({
        id: Number(r.id),
        fact: r.fact,
        kind: r.kind || "semantic",
        source: r.source || null,
        // SEC-H4: someone else's words (a notification), until confirmed.
        unconfirmed: !require("../memory/provenance").isTrustedRow(r),
        createdAt: r.created_at,
        // Faded: still recallable when asked, no longer in every prompt.
        faded: memory.strengthOf(r) < memory.FADED,
      })),
    });
  } catch (e) {
    console.error("profile memories:", e.message);
    res.status(500).json({ error: "could not load memories" });
  }
});

// The owner confirms an unconfirmed fact (SEC-H4): it becomes theirs and
// may then drive payments and messages.
router.post("/memories/:id/confirm", async (req, res) => {
  const uid = uidOf(req);
  if (!uid) return res.status(401).json({ error: "sign in required" });
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "bad id" });
  try {
    const n = await memory.confirmMemory(uid, id);
    res.json({ ok: true, confirmed: n });
  } catch (e) {
    console.error("profile memory confirm:", e.message);
    res.status(500).json({ error: "could not confirm" });
  }
});

// Removed outright, as the privacy policy says a deleted item is.
router.delete("/memories/:id", async (req, res) => {
  const uid = uidOf(req);
  if (!uid) return res.status(401).json({ error: "sign in required" });
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "bad id" });
  try {
    const n = await db.run(`DELETE FROM agent_memories WHERE user_id=$1 AND id=$2`, [uid, id]);
    res.json({ ok: true, removed: n });
  } catch (e) {
    console.error("profile memory delete:", e.message);
    res.status(500).json({ error: "could not remove" });
  }
});

module.exports = router;
