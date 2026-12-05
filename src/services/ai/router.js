/**
 * AI PROVIDER ROUTER — OPENAI ONLY (2026-10-02)
 * --------------------------------------------
 * The owner: "completely remove Gemini as the API provider and use
 * OpenAI". One provider, services/ai/openai.js; this file keeps the
 * contracts the rest of the server was written against:
 *
 *   generateReply(messages, opts)         → { reply, provider, usage, model, ms }
 *   generateReplyStream(messages, opts)   → async iterator of text deltas
 *   generateWithTools({contents, system, declarations}) → { functionCalls, text }
 *   generateWithToolsStream({…, onDelta}) → the same, text streamed
 *   transcribeAudio(buffer, mime, opts)   → { text, language } | null
 *
 * `messages` is [{ role, content, images? }]; `contents` is Gemini's
 * content shape (the tool loop's), converted inside openai.js. A busy
 * provider (429/503) is retried once on the fallback model; a transient
 * network error is retried once after a short pause.
 *
 * THE FREE MODEL (client, 2026-12-05): a request from someone without an
 * active plan, or out of credits, is answered by Gemini (billing/service.js
 * usesFreeModel). Only the everyday replies: a caller that names its own
 * model (the Manager's strong model, research) stays on OpenAI. Any Gemini
 * failure is answered by OpenAI instead, so nothing the user does breaks.
 */

// The same instructions as every conversation (ai/voicePrompt.js, 2026-10-02);
// the old default still promised food ordering, a feature removed weeks ago.
const SYSTEM_PROMPT = require("../../ai/voicePrompt").assistantRules("the assistant", "");

const openai = require("./openai");

const TIMEOUT_MS = 30_000;

/** A model name from the environment, or the fallback — never an empty string. */
function envModel(name, fallback) {
  const v = process.env[name];
  if (typeof v !== "string") return fallback;
  const s = v.trim();
  if (!s || !/^[a-z0-9.:_-]+$/i.test(s)) return fallback;
  return s;
}

const chatModel = () => openai.models.chat();
const fallbackModel = () => openai.models.fallback();

function isTransient(e) {
  const msg = String((e && e.message) || "");
  return e?.name === "TimeoutError" || e?.name === "AbortError" || /timeout|ECONNRESET|EAI_AGAIN|fetch failed/i.test(msg) || /\b5\d\d\b/.test(msg);
}

/**
 * "gemini" when this request's user is on the free model, else "openai".
 * Decided once per request (cached in its ALS store); background work
 * with no request stays on OpenAI.
 */
async function providerFor(explicitModel) {
  if (explicitModel || !openai.gemini.ready()) return "openai";
  const spend = require("../../ops/spend");
  const s = spend.store();
  const uid = spend.currentUser();
  if (!s || !uid) return "openai";
  if (s.freeModel === undefined) {
    s.freeModel = require("../../billing/service").usesFreeModel(uid).catch(() => false);
  }
  return (await s.freeModel) ? "gemini" : "openai";
}

let geminiFailures = 0;
/** Runs on Gemini; on any error, logs once in a while and runs on OpenAI. */
async function viaFree(provider, runGemini, runOpenAI, { started = () => false } = {}) {
  if (provider !== "gemini") return runOpenAI();
  try {
    return await runGemini();
  } catch (e) {
    // A stream that already spoke cannot start again elsewhere.
    if (started()) throw e;
    if (geminiFailures++ % 20 === 0) console.warn(`gemini: failed (${String(e.message).slice(0, 160)}) — answered by OpenAI`);
    return runOpenAI();
  }
}

/** The second try: once more on the same model after a pause, then the fallback model when busy. */
async function withRetry(run, { model, noRetry = false } = {}) {
  try {
    return await run(model);
  } catch (e) {
    if (noRetry) throw e;
    if (isTransient(e) && !openai.isBusy(e)) {
      await new Promise((res) => setTimeout(res, 800));
      return run(model);
    }
    if (openai.isBusy(e) && fallbackModel() !== (model || chatModel())) {
      console.warn(`openai: ${model || chatModel()} busy (${e.status}) — retrying on ${fallbackModel()}`);
      return run(fallbackModel());
    }
    throw e;
  }
}

/**
 * generateReply(messages, opts) — opts: system, extraSystem, model, json,
 * schema, timeoutMs, noRetry, temperature, maxTokens.
 */
async function generateReply(messages, opts = {}) {
  const system = opts.system || SYSTEM_PROMPT + (opts.extraSystem || "");
  const args = (model, provider) => ({
    messages, system, model, provider, json: !!opts.json, schema: opts.schema || null,
    temperature: opts.temperature, maxTokens: opts.maxTokens,
    timeoutMs: Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : TIMEOUT_MS,
  });
  const out = await viaFree(await providerFor(opts.model),
    () => openai.chat(args(null, "gemini")),
    () => withRetry((model) => openai.chat(args(model, "openai")), { model: opts.model || null, noRetry: !!opts.noRetry }));
  return { reply: out.text, provider: out.provider || "openai", usage: out.usage, model: out.model, ms: out.ms };
}

/** The voice-latency path: text deltas as they are generated. */
async function* generateReplyStream(messages, opts = {}) {
  const system = opts.system || SYSTEM_PROMPT + (opts.extraSystem || "");
  const chunks = [];
  let done = false;
  let error = null;
  let wake = () => {};
  let spoke = false;
  const once = (provider) => openai.chat({
    messages, system, model: provider === "gemini" ? null : opts.model || null, provider, json: !!opts.json,
    timeoutMs: Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 60_000,
    stream: true,
    onDelta: (d) => { spoke = true; chunks.push(d); wake(); },
  });
  const run = viaFree(await providerFor(opts.model), () => once("gemini"), () => once("openai"), { started: () => spoke })
    .then(() => { done = true; wake(); }, (e) => { error = e; done = true; wake(); });
  for (;;) {
    if (chunks.length) { yield chunks.shift(); continue; }
    if (done) break;
    await new Promise((res) => { wake = res; });
  }
  await run;
  if (error) throw error;
}

/** The assistant's tool loop, in Gemini's content shape (see openai.fromContents). */
async function generateWithTools({ contents, system, declarations = [], _model = null, timeoutMs = 0 }) {
  const out = await viaFree(await providerFor(_model),
    () => openai.chat({ contents, system, provider: "gemini", declarations, timeoutMs: timeoutMs || TIMEOUT_MS }),
    () => withRetry(
      (model) => openai.chat({ contents, system, model, declarations, timeoutMs: timeoutMs || TIMEOUT_MS }),
      { model: _model || null },
    ));
  return { functionCalls: out.functionCalls, text: out.text, textSignature: undefined, provider: out.provider || "openai" };
}

async function generateWithToolsStream({ contents, system, declarations = [], onDelta = () => {}, _model = null, timeoutMs = 0 }) {
  let spoke = false;
  const tell = (d) => { spoke = true; onDelta(d); };
  const out = await viaFree(await providerFor(_model),
    () => openai.chat({ contents, system, provider: "gemini", declarations, timeoutMs: timeoutMs || 60_000, stream: true, onDelta: tell }),
    () => withRetry(
      (model) => openai.chat({ contents, system, model, declarations, timeoutMs: timeoutMs || 60_000, stream: true, onDelta: tell }),
      { model: _model || null },
    ), { started: () => spoke });
  return { functionCalls: out.functionCalls, text: out.text, textSignature: undefined, provider: out.provider || "openai" };
}

/**
 * A recording → { text, language }, or null when nothing could be heard
 * or the provider is not set up. opts: language (expected ISO code), hint, timeoutMs.
 */
async function transcribeAudio(buffer, mimeType, opts = {}) {
  if (!openai.ready()) return null;
  if (!buffer || !buffer.length) return { text: "", language: "unknown" };
  try {
    const out = await withRetry(
      () => openai.transcribe(buffer, mimeType, {
        language: opts.language || "", hint: opts.hint || "",
        timeoutMs: Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 60_000,
      }),
      { noRetry: !!opts.noRetry },
    );
    return { text: out.text, language: out.language || "unknown" };
  } catch (e) {
    console.warn("openai stt failed:", e.message);
    return null;
  }
}

module.exports = {
  providerFor,
  viaFree,
  generateWithTools,
  generateWithToolsStream,
  envModel,
  chatModel,
  fallbackModel,
  generateReply,
  generateReplyStream,
  transcribeAudio,
  SYSTEM_PROMPT,
};
