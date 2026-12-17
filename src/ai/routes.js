/**
 * /ai — the backend half of the app's assistant (2026-09-29).
 *
 * The phone's turns reach OpenAI through this server (ai/proxy.js, and
 * the Realtime voice with a key minted here). These routes are what the
 * model stands on — the context and memory, the tools, the approvals,
 * the record:
 *
 *   GET  /ai/config          models, voice, routing words
 *   POST /ai/context         one turn's system instruction, tools and
 *                            history (ai/context.js)
 *   POST /ai/tool            run a tool the model called (ai/tool.js)
 *   POST /ai/turn            claim-check and record the reply (ai/turn.js)
 *
 * Mounted behind appAuth (server.js). Background, stored-data and
 * multi-user work stays on the server's own agent (agents/runtime.js).
 */
const express = require("express");
const router = express.Router();
const sessions = require("./sessions");

/** The signed-in account, or null (anonymous dev sessions have none). */
function userOf(req, res) {
  const uid = Number(req.user && req.user.sub);
  if (!Number.isInteger(uid) || uid <= 0) {
    res.status(401).json({ error: "sign in required" });
    return null;
  }
  // Deleted on this pod a moment ago: nothing more is created or written.
  if (sessions.isErased(uid)) {
    res.status(401).json({ error: "account deleted" });
    return null;
  }
  return uid;
}

router.get("/config", async (req, res) => {
  const uid = userOf(req, res);
  if (!uid) return;
  res.json(await require("./config").forUser(uid));
});

router.post("/context", async (req, res) => {
  const uid = userOf(req, res);
  if (!uid) return;
  const body = req.body && typeof req.body === "object" ? req.body : {};
  // A LIVE SESSION HAS NO WORDS YET (2026-09-30): the app opens the session
  // and each turn before the transcript is final, so an empty text is an
  // app note, not a mistake.
  if (body.mode === "live" && (typeof body.text !== "string" || !body.text.trim())) {
    body.text = body.turnOnly ? "[SYSTEM] Live turn" : "[SYSTEM] Live session starting";
  }
  if (typeof body.text !== "string" || !body.text.trim()) {
    return res.status(400).json({ error: "text required" });
  }
  res.json(await require("./context").prepare(uid, body));
});

router.post("/tool", async (req, res) => {
  const uid = userOf(req, res);
  if (!uid) return;
  const out = await require("./tool").runTool(uid, req.body && typeof req.body === "object" ? req.body : {});
  res.status(out.status).json(out.json);
});

router.post("/turn", async (req, res) => {
  const uid = userOf(req, res);
  if (!uid) return;
  const out = await require("./turn").recordTurn(uid, req.body && typeof req.body === "object" ? req.body : {});
  res.status(out.status).json(out.json);
});

/**
 * A LIVE TURN'S AUDIO, for review (2026-10-01, src/live/turnAudio.js):
 * multipart with `user` (PCM16 mono, user_rate Hz, default 16000) and
 * `agent` (PCM16 mono, agent_rate Hz, default 24000), plus turn_id and
 * started_at. Stored only for a user who said yes to "help improve";
 * otherwise 204 and the phone simply stops sending.
 */
const turnAudioUpload = require("multer")({
  storage: require("multer").memoryStorage(),
  limits: { fileSize: 6 * 1024 * 1024, files: 2, fields: 8 },
});
/**
 * WHY THE FAST VOICE GAVE WAY (2026-10-01). The phone reports the reason
 * it fell back to the classic voice, so "why did Live drop for the
 * client?" is in the server log — and, for an error, in the developer's
 * inbox (once an hour).
 */
router.post("/live-fallback", async (req, res) => {
  const uid = userOf(req, res);
  if (!uid) return;
  const reason = String((req.body && req.body.reason) || "").slice(0, 200);
  const keep = req.body && req.body.keep_live === true;
  console.log(`ai: live fallback uid=${uid} keepLive=${keep} build=${Number((req.body && req.body.build) || req.get("X-App-Build")) || 0} reason=${JSON.stringify(reason)}`);
  if (!keep && /error|fail|quota|429|exhaust|unavailable|closed|denied|timeout|refused/i.test(reason)) {
    require("../feedback/store").alert(`Fast voice fell back to the classic voice: ${reason.slice(0, 120)}`,
      { details: `user ${uid}, build ${Number((req.body && req.body.build) || req.get("X-App-Build")) || 0}`, windowMs: 3600_000 }).catch(() => {});
  }
  res.json({ ok: true });
});

router.post("/turn-audio", turnAudioUpload.fields([{ name: "user", maxCount: 1 }, { name: "agent", maxCount: 1 }]),
  async (req, res) => {
    const uid = userOf(req, res);
    if (!uid) return;
    const f = req.files || {};
    const body = req.body || {};
    const turnId = String(body.turn_id || "").trim();
    if (!turnId) return res.status(400).json({ error: "turn_id required" });
    const rate = (v, d) => { const n = Number(v); return n >= 8000 && n <= 48000 ? Math.round(n) : d; };
    try {
      const id = await require("../live/turnAudio").save(uid, {
        turnId,
        userPcm: f.user && f.user[0] ? f.user[0].buffer : null,
        userRate: rate(body.user_rate, 16000),
        agentPcm: f.agent && f.agent[0] ? f.agent[0].buffer : null,
        agentRate: rate(body.agent_rate, 24000),
        startedAt: Number(body.started_at) || Date.now(),
      });
      if (!id) return res.status(204).end();
      res.json({ ok: true, id });
    } catch (e) {
      res.status(400).json({ error: String(e.message || e).slice(0, 120) });
    }
  });

/**
 * THE PHONE'S MODEL (2026-10-02, src/ai/proxy.js): Gemini's request shape
 * in, Gemini's response shape out, OpenAI behind it. `stream: true` in
 * the body makes it server-sent events, one chunk per `data:` line.
 */
// The phone's model never needs a provider's own error text (it can carry
// key fragments and org ids, security audit 2026-12-03): a sentence it can
// show, or the generic one. safeErrors.middleware misses the nested shape.
function safeMessage(e, status) {
  const { looksInternal, generic } = require("../infra/safeErrors");
  const msg = String((e && e.message) || e || "").slice(0, 200);
  return !msg || looksInternal(msg) || /api key|sk-|org-|proj_|openai/i.test(msg) ? generic(status) : msg;
}

/** Does this Gemini-shaped request ask for spoken audio (cloud TTS)? */
function wantsAudio(body) {
  const gen = (body && (body.generationConfig || body.generation_config)) || {};
  const m = gen.responseModalities || gen.response_modalities || [];
  return Array.isArray(m) && m.some((x) => String(x).toUpperCase() === "AUDIO");
}

// One wallet look-up per user a minute, not one per spoken sentence.
const hdCache = new Map(); // uid -> { at, ok }
async function hdVoiceAllowed(uid) {
  if (String(process.env.HD_VOICE_GATE || "on").toLowerCase() === "off") return true;
  const hit = hdCache.get(uid);
  if (hit && Date.now() - hit.at < 60_000) return hit.ok;
  // Fails closed to the free phone voice: premiumVoiceFor already answers
  // false when the wallet cannot be read.
  const ok = await require("./config").premiumVoiceFor(uid).catch(() => false);
  hdCache.set(uid, { at: Date.now(), ok });
  if (hdCache.size > 5000) hdCache.delete(hdCache.keys().next().value);
  return ok;
}

// At most GENERATE_INFLIGHT requests per user at once (security audit
// 2026-12-03): the body may be 25 MB (whole PDFs), and many large bodies in
// parallel could push the shared 3.8 GB server into swap.
const GENERATE_INFLIGHT = 4;
const inflight = new Map(); // uid -> count
router.post("/generate", (req, res, next) => {
  const uid = Number(req.user && req.user.sub) || 0;
  const n = inflight.get(uid) || 0;
  if (uid && n >= GENERATE_INFLIGHT) {
    return res.status(429).json({ error: { message: "Please wait for the previous answer to finish." } });
  }
  inflight.set(uid, n + 1);
  let done = false;
  const release = () => {
    if (done) return;
    done = true;
    const left = (inflight.get(uid) || 1) - 1;
    if (left > 0) inflight.set(uid, left); else inflight.delete(uid);
  };
  res.on("finish", release);
  res.on("close", release);
  next();
}, express.json({ limit: "25mb" }), async (req, res) => {
  const uid = userOf(req, res);
  if (!uid) return;
  const body = req.body || {};
  const proxy = require("./proxy");
  // THE USER'S WALLET (owner, 2026-12-15): with the wallet enforced and no
  // credits left, the answer is a 402 the phone recognises, and its own
  // helper takes over (opens apps, sets reminders…, otherwise asks for a
  // recharge). The check fails open: a wallet error never blocks an answer.
  const may = await require("../billing/service").allowed(uid, "turn").catch(() => ({ ok: true }));
  if (!may.ok) {
    const error = { message: may.message, status: 402, code: may.code || "credits" };
    if (!body.stream) return res.status(402).json({ error });
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.write(`data: ${JSON.stringify({ error })}\n\n`);
    res.write("data: [DONE]\n\n");
    return res.end();
  }
  // HD VOICE IS A PAID-PLAN FEATURE (cost plan 2026-12-17, rank 9a): the
  // app's "HD voice" toggle is not plan-gated, so any free user could turn
  // on paid gpt-4o-mini-tts for every sentence. Spoken audio is served only
  // to those the voice tier allows (config.premiumVoiceFor: a plan with
  // Live voice, or AI_VOICE=premium). Refused sentences get a 402 and the
  // phone's own voice says them (lib/ai/speech.dart _pump). HD_VOICE_GATE=off
  // restores the old behaviour.
  if (wantsAudio(body) && !(await hdVoiceAllowed(uid))) {
    const error = { message: "HD voice is part of the paid plans. The phone's voice is used instead.", status: 402, code: "saver" };
    if (!body.stream) return res.status(402).json({ error });
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.write(`data: ${JSON.stringify({ error })}\n\n`);
    res.write("data: [DONE]\n\n");
    return res.end();
  }
  if (!body.stream) {
    try {
      let last = null;
      await proxy.generate(body, { stream: false, userId: uid, emit: (j) => { last = j; } });
      return res.json(last || { candidates: [] });
    } catch (e) {
      console.warn("ai/generate failed:", e.message);
      const status = e.status === 429 ? 429 : e.status === 402 ? 402 : 502;
      return res.status(status).json({ error: { message: safeMessage(e, status) } });
    }
  }
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();
  const send = (j) => res.write(`data: ${JSON.stringify(j)}\n\n`);
  try {
    await proxy.generate(body, { stream: true, userId: uid, emit: send });
  } catch (e) {
    console.warn("ai/generate stream failed:", e.message);
    send({ error: { message: safeMessage(e, e.status || 502), status: e.status || 0 } });
  }
  res.write("data: [DONE]\n\n");
  res.end();
});

/**
 * THE DRAFT PAD (2026-10-04): writes or edits the pad's text, streamed as
 * `data: {"t": "..."}` lines and `data: [DONE]` (see ./draft.js).
 */
router.post("/draft", express.json({ limit: "2mb" }), async (req, res) => {
  const uid = userOf(req, res);
  if (!uid) return;
  const body = req.body && typeof req.body === "object" ? req.body : {};
  if (typeof body.instruction !== "string" || !body.instruction.trim()) {
    return res.status(400).json({ error: "instruction required" });
  }
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();
  const send = (j) => res.write(`data: ${JSON.stringify(j)}\n\n`);
  try {
    await require("./draft").streamDraft(body, (t) => send({ t }));
  } catch (e) {
    console.warn("ai/draft failed:", e.message);
    send({ error: { message: safeMessage(e, e.status || 502), status: e.status || 0 } });
  }
  res.write("data: [DONE]\n\n");
  res.end();
});

/** How she sounds on the fast voice (the owner, 2026-10-02: "there is no emotion in the voice"). */
const VOICE_STYLE =
  "VOICE: a natural, clear, warm voice. Talk like a trusted personal assistant who knows them — respectful and kind, relaxed rather than formal, never curt or over-familiar; sound like a real person in a conversation, not a reader — lively, natural intonation, real " +
  "feeling that follows what they say (delight, concern, a smile in the voice, calm firmness when it " +
  "is serious). Short sentences, no filler, never read a list aloud. Match their language and energy.\n" +
  // The owner, 2026-10-03: never an American accent for Indian languages.
  "ACCENT: always an Indian accent, never American or British. Kannada, Hindi, Malayalam, Tamil, " +
  "Telugu and every Indian language with its own native pronunciation, like a native speaker; " +
  "English in a natural Indian English accent; mixed Kannada-English or Hindi-English the way " +
  "people in India speak it.";

// From this build the phone answers all of a response's tool calls together.
const PARALLEL_TOOLS_BUILD = 154;
/**
 * THE NEXT STEP OF A TASK IN ANOTHER APP (ai/screenTask.js): the phone sends
 * the goal, its screen and the steps so far; one step comes back.
 */
router.post("/screen/step", async (req, res) => {
  const uid = userOf(req, res);
  if (!uid) return;
  const b = req.body || {};
  try {
    const step = await require("./screenTask").nextStep({ goal: b.goal, screen: b.screen, history: b.history });
    console.log(`ai: screen step uid=${uid} ${step.action}${step.node != null ? " #" + step.node : ""}${step.sensitive ? " (needs yes)" : ""}`);
    res.json(step);
  } catch (e) {
    res.status(e.status === 400 ? 400 : 502).json({ error: String(e.message || e).slice(0, 200) });
  }
});

/** A short-lived key for the phone's own realtime voice session (Phase C). */
/**
 * The tools a phone asks its live session to have, bounded (2026-12-12):
 * at most LIVE_TOOLS_MAX entries (default 200, today's app sends far
 * fewer) and 256 KB in all, so a doctored request cannot hand OpenAI an
 * arbitrarily large session at our cost. Over the limit: the first ones
 * that fit are kept and the cut is logged, never a failed voice session.
 */
function liveTools(raw) {
  if (!Array.isArray(raw)) return [];
  const max = Math.max(1, Number(process.env.LIVE_TOOLS_MAX) || 200);
  const out = [];
  let bytes = 0;
  for (const t of raw) {
    if (out.length >= max) break;
    if (!t || typeof t !== "object") continue;
    const size = Buffer.byteLength(JSON.stringify(t));
    if (bytes + size > 256 * 1024) break;
    bytes += size;
    out.push(t);
  }
  if (out.length < raw.length) console.warn(`ai: live tools cut from ${raw.length} to ${out.length}`);
  return out;
}

router.post("/realtime/secret", async (req, res) => {
  const uid = userOf(req, res);
  if (!uid) return;
  try {
    // THE WALLET: with credits enforced, live voice is for a plan that
    // includes it and a wallet that can pay for it. 402 with a sentence;
    // the phone then uses the standard voice, as on any live failure.
    const may = await require("../billing/service").allowed(uid, "live");
    if (!may.ok) return res.status(402).json({ error: may.message, code: may.code });
    // THE SAVER VOICE (owner, 2026-12-15): the realtime voice only where it
    // is worth paying for (config.js voiceTier); older apps that still ask
    // fall back to the standard voice, as on any refusal here.
    if (!(await require("./config").premiumVoiceFor(uid))) {
      return res.status(402).json({ error: "Live voice is part of the paid plans. Standard voice is used instead.", code: "saver" });
    }
    const openai = require("../services/ai/openai");
    const b = req.body || {};
    const cfg = require("./config");
    const profile = await require("../users/context").getProfile(uid).catch(() => null);
    const language = cfg.speechLanguage(profile && profile.user && profile.user.preferred_language).slice(0, 2);
    const out = await openai.realtimeClientSecret({
      language, silenceMs: cfg.liveBlock(uid).silenceMs, user: uid,
      parallelTools: (Number(req.get("X-App-Build")) || 0) >= PARALLEL_TOOLS_BUILD,
      // The phone's pick, else their saved one (a pick used to be ignored).
      voice: typeof b.voice === "string" && require("./proxy").REALTIME_VOICES.includes(b.voice.trim().toLowerCase())
        ? b.voice.trim().toLowerCase()
        : require("./proxy").voiceOf(profile),
      instructions: (VOICE_STYLE + "\n\n" + String(b.instructions || "")).slice(0, 60_000),
      tools: liveTools(b.tools),
    });
    // maxSessionSec: the app ends the session after this (config.liveBlock).
    res.json({ value: out.value, expiresAt: out.expiresAt, model: out.model, maxSessionSec: cfg.liveSessionMaxSec() });
  } catch (e) {
    res.status(e.status === 402 ? 402 : 502).json({ error: safeMessage(e, e.status === 402 ? 402 : 502) });
  }
});

/** The voices the picker offers (ai/liveVoices.js), grouped by the app. */
router.get("/voices", (req, res) => {
  const uid = userOf(req, res);
  if (!uid) return;
  // Only voices she can speak in, so a pick is what she uses.
  res.json({ voices: require("./liveVoices").offered(), default: require("./proxy").DEFAULT_VOICE });
});

/** A voice's own sample (spoken once in that voice, then kept). */
router.get("/voices/:id/sample", async (req, res) => {
  const uid = userOf(req, res);
  if (!uid) return;
  try {
    const wav = await require("./liveVoices").sample(req.params.id);
    if (!wav) return res.status(404).json({ error: "no such voice" });
    res.set("Content-Type", "audio/wav").set("Cache-Control", "private, max-age=604800").send(wav);
  } catch (e) {
    console.error(`ai: voice sample ${req.params.id} failed: ${String(e.message || e).slice(0, 160)}`);
    res.status(502).json({ error: "sample not ready, try again" });
  }
});

/** The orb's hello in a Live voice: generated once per voice and shared. */
async function serveGreeting(req, res) {
  const uid = userOf(req, res);
  if (!uid) return;
  try {
    const wav = await require("./liveVoices").greeting(req.params.id, req.query.line);
    if (!wav) return res.status(400).json({ error: "unknown voice or line" });
    res.set("Content-Type", "audio/wav").set("Cache-Control", "private, max-age=604800").send(wav);
  } catch (e) {
    console.error(`ai: greeting ${req.params.id} failed: ${String(e.message || e).slice(0, 160)}`);
    res.status(502).json({ error: "greeting not ready, try again" });
  }
}

// v6 (2026-11-04): the faster hello — a new path so phones fetch it again.
router.get("/voices/:id/greeting-v6", serveGreeting);

// Connected apps' voice sessions speak the same way (src/platform/voice.js).
router.VOICE_STYLE = VOICE_STYLE;
router.liveTools = liveTools;

module.exports = router;
