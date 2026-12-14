/**
 * OPENAI — THE ONE MODEL PROVIDER (2026-10-02, the owner: "completely
 * remove Gemini as the API provider and use OpenAI").
 *
 * Everything the server asks a model for goes through here: a reply
 * (with pictures or a PDF in the question), a reply with tool calls (the
 * assistant's own tool loop, in Gemini's content shape the callers still
 * speak), a transcript of a recording, spoken audio, a picture made or
 * edited, and a short-lived key for the phone's realtime voice. One key,
 * OPENAI_API_KEY; the models by env with sane defaults:
 *
 *   OPENAI_MODEL            gpt-5.4-nano     replies, tools, planning
 *   OPENAI_SMART_MODEL      gpt-4.1          documents, when asked for
 *   OPENAI_STT_MODEL        gpt-4o-transcribe
 *   OPENAI_TTS_MODEL        gpt-4o-mini-tts  (voice OPENAI_TTS_VOICE, default shimmer)
 *   OPENAI_IMAGE_MODEL      gpt-image-2      make AND edit pictures
 *   OPENAI_REALTIME_MODEL   gpt-realtime-2.1 the phone's fast voice (reasoning OPENAI_RT_REASONING, low)
 *   OPENAI_EMBED_MODEL      text-embedding-3-small (memory/embeddings.js)
 *
 * The callers' contracts are unchanged (services/ai/router.js): what was
 * written against Gemini keeps working, only the provider behind it moved.
 */
const BASE = () => String(process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
const TIMEOUT_MS = 30_000;
const spend = require("../../ops/spend");

function key() {
  return String(process.env.OPENAI_API_KEY || "").trim();
}
function ready() {
  return Boolean(key());
}

function env(name, fallback) {
  const v = String(process.env[name] || "").trim();
  return v && /^[a-z0-9.:_-]+$/i.test(v) ? v : fallback;
}
const REASONS_BY_DEFAULT = /^gpt-(5|6|7)/i;
// THE IMAGE MODEL THAT EXISTS. OpenAI retires picture models (gpt-image-1,
// then gpt-image-1.5 on this account), and the server's .env still names
// the old one. When OpenAI answers that a configured model does not exist,
// pictures move to IMAGE_FALLBACK for the life of the process, with one log
// line, instead of failing every time.
const IMAGE_FALLBACK = "gpt-image-2";
const goneImageModels = new Set();
function imageModelNow(configured) {
  return goneImageModels.has(configured) ? IMAGE_FALLBACK : configured;
}
function imageModelGone(e) {
  return e && e.status === 400 && /does not exist|model_not_found/i.test(`${e.message} ${e.body}`);
}
async function withImageModel(pick, run) {
  const model = pick();
  try {
    return await run(model);
  } catch (e) {
    if (!imageModelGone(e) || model === IMAGE_FALLBACK) throw e;
    goneImageModels.add(model);
    console.warn(`openai image: ${model} no longer exists; using ${IMAGE_FALLBACK}`);
    return run(IMAGE_FALLBACK);
  }
}

const models = {
  // gpt-5.4-nano for the brain since 2026-10-06 (the owner: "switch chat to
  // a cheaper model"): $0.20 / $1.25 per 1M tokens against gpt-4.1's
  // $2 / $8, at the same ~0.8 s for a tool call. gpt-6-luna is cheaper
  // still but measured 2.5-3 s per reply on Chat Completions.
  chat: () => env("OPENAI_MODEL", "gpt-5.4-nano"),
  fast: () => env("OPENAI_FAST_MODEL", "gpt-4.1-mini"),
  smart: () => env("OPENAI_SMART_MODEL", "gpt-4.1"),
  fallback: () => env("OPENAI_FALLBACK_MODEL", "gpt-4.1-mini"),
  search: () => env("OPENAI_SEARCH_MODEL", "gpt-4.1-mini"),
  stt: () => env("OPENAI_STT_MODEL", "gpt-4o-transcribe"),
  tts: () => env("OPENAI_TTS_MODEL", "gpt-4o-mini-tts"),
  // Keep the cached greeting, spoken fallback, and Realtime conversation on
  // one voice preset. Sage is also available in the Realtime API.
  ttsVoice: () => env("OPENAI_TTS_VOICE", "marin"),
  // gpt-image-1.5, not gpt-image-1 (2026-11-25): the account answers "The
  // model 'gpt-image-1' does not exist", so every picture fell through to
  // the keyless provider, which now answers 402 — no picture was made at
  // all, on live and on dev (39 failures in one morning's log).
  // gpt-image-2 (2026-12-03): the account no longer has gpt-image-1.5 either
  // ("does not exist", every quote card and poster failed on live). A
  // configured model that is gone falls back to IMAGE_FALLBACK by itself.
  image: () => imageModelNow(env("OPENAI_IMAGE_MODEL", IMAGE_FALLBACK)),
  imageEdit: () => imageModelNow(env("OPENAI_IMAGE_EDIT_MODEL", env("OPENAI_IMAGE_MODEL", IMAGE_FALLBACK))),
  // gpt-realtime-2.1, never -mini (2026-10-06, production): -mini refuses
  // parallel_tool_calls with tools, so every Realtime session failed (502).
  realtime: () => env("OPENAI_REALTIME_MODEL", "gpt-realtime-2.1"),
  embed: () => env("OPENAI_EMBED_MODEL", "text-embedding-3-small"),
};

/** The voices gpt-4o-mini-tts and gpt-realtime offer. */
const VOICES = ["alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse", "marin", "cedar"];

class OpenAIError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = "OpenAIError";
    this.status = status;
    this.body = String(body || "").slice(0, 600);
  }
}

// A 429 or a 5xx quiets the provider for a moment so twenty callers do
// not hammer it; isBusy lets the router decide on a fallback model.
let busyUntil = 0;
function isBusy(e) {
  return e && (e.status === 429 || e.status === 503 || e.status === 529);
}

async function call(path, { body, form, timeoutMs = TIMEOUT_MS, raw = false, headers = {} } = {}) {
  const k = key();
  if (!k) throw new OpenAIError("OPENAI_API_KEY is not set", 0, "");
  // The spend circuit-breaker (ops/budget.js): today's global and
  // per-user caps, checked before any money is spent.
  await require("../../ops/budget").check({ path });
  const h = { authorization: `Bearer ${k}`, ...headers };
  let payload = form;
  if (!form) {
    h["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  // ONE RETRY on a connection that never got a response ("fetch failed":
  // the network, not OpenAI); never on an HTTP error, which has an answer.
  const started = Date.now();
  const send = () => fetch(`${BASE()}${path}`, {
    method: "POST", headers: h, body: payload,
    signal: AbortSignal.timeout(Math.max(1000, timeoutMs - (Date.now() - started))),
  });
  let r;
  try {
    r = await send();
  } catch (e) {
    const network = e && e.name === "TypeError" && /fetch failed/i.test(String(e.message));
    if (!network || form || Date.now() - started > timeoutMs - 2000) throw e;
    console.warn(`openai ${path}: fetch failed (${(e.cause && e.cause.code) || "network"}) — retrying once`);
    await new Promise((res) => setTimeout(res, 300));
    r = await send();
  }
  if (!r.ok) {
    const text = await r.text().catch(() => "");
    if (r.status === 429) busyUntil = Date.now() + 15_000;
    throw new OpenAIError(`openai ${path} ${r.status}: ${text.slice(0, 300) || "(empty body)"}`, r.status, text);
  }
  // The spend meter (ops/spend.js): what this call cost, and for whom.
  const sent = body || { model: form && typeof form.get === "function" ? String(form.get("model") || "") : "" };
  if (raw) {
    // A stream's usage arrives at its end (readStream); speech has none.
    if (path.startsWith("/audio/speech")) spend.openai(path, sent, null);
    return r;
  }
  const data = await r.json();
  spend.openai(path, sent, data);
  return data;
}

// ---------------------------------------------------------------- messages

function dataUrl(mime, data) {
  return `data:${mime || "image/jpeg"};base64,${Buffer.isBuffer(data) ? data.toString("base64") : String(data)}`;
}

/** A picture or a document as a message part. */
function mediaPart(mime, data, filename) {
  const m = String(mime || "image/jpeg").toLowerCase();
  if (m === "application/pdf") {
    return { type: "file", file: { filename: filename || "document.pdf", file_data: dataUrl(m, data) } };
  }
  if (m.startsWith("audio/")) {
    // Chat models hear wav and mp3; anything else is transcribed first (transcribe()).
    const format = /mp3|mpeg/.test(m) ? "mp3" : "wav";
    return { type: "input_audio", input_audio: { data: Buffer.isBuffer(data) ? data.toString("base64") : String(data), format } };
  }
  return { type: "image_url", image_url: { url: dataUrl(m, data) } };
}

/**
 * The simple shape the router's generateReply takes:
 * [{ role: "user"|"assistant"|"system", content, images?: [{mime,data,filename?}] }]
 */
/**
 * PROMPT CACHING (2026-12-03). OpenAI bills a repeated request prefix at a
 * fraction of the price and answers it faster, but only up to the first
 * byte that differs. Measured on this account: the request is laid out as
 * system prompt, then tools, then messages. Our system prompt ended with
 * what changes every turn (the clock, memories, unread messages, THIS TURN
 * notes), so the tools and the whole conversation after it were never
 * cached.
 *
 * The prompt builders put TURN_MARK between what stays the same and what
 * changes. Here the part after the mark leaves the system prompt and goes
 * in as a system message just before the newest user message: the stable
 * rules, the tools and the earlier conversation now form a prefix that
 * repeats from turn to turn. A prompt without the mark is sent as before.
 */
const TURN_MARK = "\n\n=== THIS TURN'S CONTEXT ===\n";
const MARK_TEXT = TURN_MARK.trim();

function splitSystem(system) {
  const s = String(system || "");
  const i = s.indexOf(MARK_TEXT);
  if (i < 0) return { stable: s, turn: "" };
  return { stable: s.slice(0, i).trimEnd(), turn: s.slice(i + MARK_TEXT.length).trim() };
}

/** The prompt as one text, for paths that take a single instruction. */
function joinSystem(system) {
  const { stable, turn } = splitSystem(system);
  return turn ? `${stable}\n\n${turn}` : stable;
}

/** Moves the turn's context next to the newest user message. */
function placeTurnContext(out, system) {
  const { stable, turn } = splitSystem(system);
  if (!turn) return out;
  if (out.length && out[0].role === "system") out[0] = { role: "system", content: stable };
  let at = out.length;
  for (let k = out.length - 1; k > 0; k--) {
    if (out[k].role === "user") { at = k; break; }
  }
  out.splice(at, 0, { role: "system", content: turn });
  return out;
}

/** A stable, anonymous cache key per user: one person's turns share a prefix. */
function cacheKeyFor(userId) {
  const uid = Number(userId);
  if (!Number.isInteger(uid) || uid <= 0) return undefined;
  return "u" + require("crypto").createHash("sha256").update(`myassistant:${uid}`).digest("hex").slice(0, 20);
}

function currentUserId() {
  try { return require("../../ops/spend").currentUser(); } catch (_) { return undefined; }
}

function fromSimple(system, messages) {
  const out = [];
  if (system) out.push({ role: "system", content: String(system) });
  for (const m of messages || []) {
    const role = m.role === "assistant" ? "assistant" : m.role === "system" ? "system" : "user";
    const media = Array.isArray(m.images) ? m.images.filter((i) => i && i.data) : [];
    if (role === "user" && media.length) {
      out.push({
        role,
        content: [
          ...media.map((i) => mediaPart(i.mime, i.data, i.filename)),
          { type: "text", text: String(m.content ?? "") },
        ],
      });
    } else {
      out.push({ role, content: String(m.content ?? "") });
    }
  }
  return out;
}

/**
 * Gemini's content shape, which the tool loop speaks:
 *   { role: "user"|"model", parts: [{text} | {functionCall:{name,args}} |
 *     {functionResponse:{name,response}} | {inline_data|inlineData:{mime_type,data}}] }
 * → OpenAI messages. A model turn's calls get ids; the user turn that
 * follows answers them in the same order, so the ids line up.
 */
function fromContents(system, contents) {
  const out = [];
  if (system) out.push({ role: "system", content: String(system) });
  let pendingIds = [];
  let n = 0;
  for (const c of contents || []) {
    const parts = Array.isArray(c.parts) ? c.parts : [];
    if (c.role === "model") {
      const text = parts.filter((p) => typeof p.text === "string").map((p) => p.text).join("\n").trim();
      const calls = parts.filter((p) => p.functionCall).map((p) => ({
        id: `call_${++n}`, type: "function",
        function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args || {}) },
      }));
      pendingIds = calls.map((c2) => c2.id);
      if (text || calls.length) {
        out.push({ role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
      }
      continue;
    }
    const responses = parts.filter((p) => p.functionResponse);
    if (responses.length) {
      responses.forEach((p, i) => {
        out.push({
          role: "tool",
          tool_call_id: pendingIds[i] || `call_${++n}`,
          content: JSON.stringify(p.functionResponse.response ?? {}),
        });
      });
      pendingIds = [];
    }
    const media = parts.filter((p) => p.inline_data || p.inlineData).map((p) => p.inline_data || p.inlineData);
    const text = parts.filter((p) => typeof p.text === "string").map((p) => p.text).join("\n");
    if (text.trim() || media.length) {
      out.push({
        role: "user",
        content: media.length
          ? [...media.map((d) => mediaPart(d.mime_type || d.mimeType, d.data)), { type: "text", text }]
          : text,
      });
    }
  }
  return out;
}

/** Function declarations (the registry's JSON schema) → OpenAI tools. */
function toTools(declarations) {
  const clean = (s) => {
    if (!s || typeof s !== "object") return { type: "object", properties: {} };
    const o = { ...s };
    if (typeof o.type === "string") o.type = o.type.toLowerCase();
    if (o.properties) {
      o.properties = Object.fromEntries(Object.entries(o.properties).map(([k, v]) => [k, clean(v)]));
      if (!o.type) o.type = "object";
    }
    if (o.items) o.items = clean(o.items);
    delete o.nullable;
    return o;
  };
  return (declarations || []).map((d) => ({
    type: "function",
    function: {
      name: d.name,
      description: String(d.description || "").slice(0, 1024),
      parameters: clean(d.parameters || d.inputSchema),
    },
  }));
}

// ---------------------------------------------------------------- chat

/**
 * One reply. Takes EITHER `messages` (the simple shape) OR `contents`
 * (Gemini's). Returns { text, functionCalls:[{name,args}], usage, model, ms }.
 * `json` asks for a JSON object; `schema` (a JSON schema) pins its shape.
 * With `stream`, the text arrives through onDelta as it is generated.
 */
async function chat({
  messages, contents, system, model, json = false, schema = null, declarations = [],
  temperature, maxTokens, timeoutMs = TIMEOUT_MS, stream = false, onDelta = () => {}, cacheKey,
} = {}) {
  const started = Date.now();
  const m = model || models.chat();
  const body = {
    model: m,
    messages: placeTurnContext(contents ? fromContents(system, contents) : fromSimple(system, messages), system),
    ...((cacheKey || cacheKeyFor(currentUserId())) ? { prompt_cache_key: cacheKey || cacheKeyFor(currentUserId()) } : {}),
    ...(declarations.length ? { tools: toTools(declarations) } : {}),
    // GPT-5 and later reason by default; Chat Completions refuses function
    // tools with reasoning on some (gpt-6-luna), and a reply waits on it.
    ...(REASONS_BY_DEFAULT.test(m) ? { reasoning_effort: "none" } : {}),
    ...(typeof temperature === "number" ? { temperature } : {}),
    ...(maxTokens ? { max_completion_tokens: maxTokens } : {}),
    ...(json
      ? schema
        ? { response_format: { type: "json_schema", json_schema: { name: "answer", schema: toTools([{ parameters: schema }])[0].function.parameters } } }
        : { response_format: { type: "json_object" } }
      : {}),
    ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
  };
  if (!stream) {
    const data = await call("/chat/completions", { body, timeoutMs });
    return finish(data, m, started);
  }
  const r = await call("/chat/completions", { body, timeoutMs, raw: true });
  return readStream(r, m, started, onDelta);
}

function parseArgs(s) {
  try { return s ? JSON.parse(s) : {}; } catch (_) { return {}; }
}

function finish(data, model, started) {
  const choice = (data.choices || [])[0] || {};
  const msg = choice.message || {};
  const text = typeof msg.content === "string" ? msg.content.trim()
    : Array.isArray(msg.content) ? msg.content.map((p) => p.text || "").join("").trim() : "";
  const functionCalls = (msg.tool_calls || [])
    .filter((c) => c.type === "function" && c.function)
    .map((c) => ({ name: c.function.name, args: parseArgs(c.function.arguments), id: c.id }));
  return { text, functionCalls, usage: data.usage || null, model: data.model || model, ms: Date.now() - started, finish: choice.finish_reason || "" };
}

/** Server-sent chat chunks → the same answer as finish(), text streamed out. */
async function readStream(r, model, started, onDelta) {
  const decoder = new TextDecoder();
  const reader = r.body.getReader();
  let buf = "";
  let text = "";
  const calls = new Map(); // index -> { id, name, args }
  let usage = null;
  let finishReason = "";
  const take = (line) => {
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    let j;
    try { j = JSON.parse(payload); } catch (_) { return; }
    if (j.usage) usage = j.usage;
    const choice = (j.choices || [])[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const d = choice.delta || {};
    if (typeof d.content === "string" && d.content) {
      text += d.content;
      try { onDelta(d.content); } catch (_) { /* a listener's problem */ }
    }
    for (const tc of d.tool_calls || []) {
      const slot = calls.get(tc.index) || { id: tc.id || "", name: "", args: "" };
      if (tc.id) slot.id = tc.id;
      if (tc.function?.name) slot.name += tc.function.name;
      if (tc.function?.arguments) slot.args += tc.function.arguments;
      calls.set(tc.index, slot);
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      take(buf.slice(0, i).trim());
      buf = buf.slice(i + 1);
    }
  }
  if (buf.trim()) take(buf.trim());
  const functionCalls = [...calls.keys()].sort((a, b) => a - b).map((k) => calls.get(k))
    .filter((c) => c.name).map((c) => ({ name: c.name, args: parseArgs(c.args), id: c.id }));
  if (usage) spend.openai("/chat/completions", { model }, { usage, model });
  return { text: text.trim(), functionCalls, usage, model, ms: Date.now() - started, finish: finishReason };
}

// ---------------------------------------------------------------- hearing and speaking

/**
 * A recording → { text, language }. `language` is the ISO-639-1 code to
 * expect (or "" to detect); `hint` is a softer version of the same. The
 * audio can be wav, mp3, m4a, webm, ogg, flac or raw pcm16 (wrapped).
 */
async function transcribe(buffer, mime, { language = "", hint = "", prompt = "", timeoutMs = 60_000 } = {}) {
  const m = String(mime || "audio/wav").toLowerCase();
  let data = buffer;
  let name = "audio.wav";
  if (/mp3|mpeg/.test(m)) name = "audio.mp3";
  else if (/m4a|mp4|aac/.test(m)) name = "audio.m4a";
  else if (/webm/.test(m)) name = "audio.webm";
  else if (/ogg|opus/.test(m)) name = "audio.ogg";
  else if (/flac/.test(m)) name = "audio.flac";
  else if (/pcm|l16|raw/.test(m)) {
    const rate = Number((/rate=(\d+)/.exec(m) || [])[1]) || 16000;
    data = wavWrap(buffer, rate);
  }
  const form = new FormData();
  form.append("model", models.stt());
  form.append("file", new Blob([data], { type: m.startsWith("audio/") ? m : "audio/wav" }), name);
  form.append("response_format", "json");
  const lang = String(language || hint || "").trim().slice(0, 2).toLowerCase();
  if (lang && /^[a-z]{2}$/.test(lang) && lang !== "un") form.append("language", lang);
  const hintText = prompt || transcriptionHint(lang || "en");
  if (hintText) form.append("prompt", String(hintText).slice(0, 800));
  const j = await call("/audio/transcriptions", { form, timeoutMs });
  const text = String(j.text || "").trim();
  if (!plausibleTranscript(text, lang)) {
    // Noise or near-silence comes back as a line of Urdu, Japanese or
    // Korean (seen 2 Oct on the client's Kannada turns). Nothing was said.
    console.warn(`openai transcribe: dropped an implausible transcript (${text.length} chars, hint ${lang || "none"})`);
    return { text: "", language: lang, dropped: true };
  }
  return { text, language: lang || String(j.language || "") };
}

/** What the transcriber is told about who is speaking (names spelled the local way). */
function transcriptionHint(lang = "") {
  const name = LANGUAGE_NAMES[lang] || "English";
  return `An Indian speaker from Karnataka speaking ${name}${name === "English" ? " (sometimes Kannada)" : " and English"}. ` +
    "Write English words in English letters. Local names: Shetty, Bhat, Hegde, Rao, Adhikari, Bhandary, Mangaluru, " +
    "Udupi, Moodbidri, Bengaluru, Puttur. Transcribe only the person speaking to the phone: background TV, " +
    "music and distant voices are not speech — when there is no clear speech, write nothing.";
}

const LANGUAGE_NAMES = {
  en: "English", hi: "Hindi", kn: "Kannada", ml: "Malayalam", ta: "Tamil", te: "Telugu", mr: "Marathi",
  bn: "Bengali", gu: "Gujarati", pa: "Punjabi", or: "Odia", ur: "Urdu", ar: "Arabic",
};
// Latin and the Indian scripts (U+0900–U+0DFF) are always plausible for our
// users; another script only when it is the language they speak.
const OWN_SCRIPT = { ur: /[\u0600-\u06FF]/g, ar: /[\u0600-\u06FF]/g };
function plausibleTranscript(text, lang = "") {
  const letters = String(text || "").replace(/[\s\d\p{P}\p{S}]/gu, "");
  if (!letters) return true;
  const ok = (letters.match(/[A-Za-z\u00C0-\u024F\u0900-\u0DFF]/g) || []).length +
    (OWN_SCRIPT[lang] ? (letters.match(OWN_SCRIPT[lang]) || []).length : 0);
  return ok / letters.length >= 0.5;
}

/** Raw 16-bit mono PCM → a WAV the transcriber accepts. */
function wavWrap(pcm, rate = 16000) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/**
 * Words → spoken audio. `format` "pcm" is 24 kHz 16-bit mono (what the
 * phone plays); "mp3" for a file. `instructions` is the manner: "warm and
 * unhurried", "firm" — the same tone words the rest of the app uses.
 */
/**
 * AN INDIAN VOICE (the owner, 2026-10-03: "it should not bring that American
 * accent … Indian accent only for Indian languages"). Every spoken line is
 * told so; VOICE_ACCENT=off drops it.
 */
const ACCENT =
  "Accent: always Indian, never American or British. Kannada, Hindi, Malayalam, Tamil, Telugu and " +
  "every Indian language in its own native pronunciation, like a native speaker from that state; " +
  "English in a natural Indian English accent; Kannada-English or Hindi-English mixed the way people " +
  "in India speak it.";
function withAccent(instructions = "") {
  if (/^(off|0|false|no)$/i.test(String(process.env.VOICE_ACCENT || "").trim())) return instructions;
  return instructions ? `${ACCENT} ${instructions}` : ACCENT;
}

async function speak(text, { voice, instructions = "", format = "pcm", timeoutMs = 90_000 } = {}) {
  instructions = withAccent(instructions);
  const v = VOICES.includes(String(voice || "")) ? voice : models.ttsVoice();
  const r = await call("/audio/speech", {
    body: {
      model: models.tts(), voice: v, input: String(text || "").slice(0, 4000),
      response_format: format === "mp3" ? "mp3" : "pcm",
      ...(instructions ? { instructions: String(instructions).slice(0, 1000) } : {}),
    },
    timeoutMs, raw: true,
  });
  const buffer = Buffer.from(await r.arrayBuffer());
  return { buffer, mime: format === "mp3" ? "audio/mpeg" : "audio/pcm;rate=24000", rate: 24000 };
}

/**
 * Speech as it is made (2026-10-02): the first audio leaves in a fraction
 * of a second and a long sentence never hits a timeout (two 30 s failures
 * on the client's long Kannada replies, waiting for the whole sentence).
 * onChunk gets 24 kHz 16-bit PCM in whole samples. Returns the byte count.
 */
async function speakStream(text, { voice, instructions = "", onChunk = () => {}, timeoutMs = 90_000, firstBytes = 4800, chunkBytes = 19_200 } = {}) {
  instructions = withAccent(instructions);
  const v = VOICES.includes(String(voice || "")) ? voice : models.ttsVoice();
  const r = await call("/audio/speech", {
    body: {
      model: models.tts(), voice: v, input: String(text || "").slice(0, 4000), response_format: "pcm",
      ...(instructions ? { instructions: String(instructions).slice(0, 1000) } : {}),
    },
    timeoutMs, raw: true,
  });
  let pending = Buffer.alloc(0);
  let total = 0;
  let first = true;
  const flush = (all) => {
    const n = pending.length - (pending.length % 2);
    if (n <= 0 || (!all && n < (first ? firstBytes : chunkBytes))) return;
    onChunk(Buffer.from(pending.subarray(0, n)));
    total += n;
    pending = pending.subarray(n);
    first = false;
  };
  const reader = r.body.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value && value.length) pending = Buffer.concat([pending, Buffer.from(value)]);
    flush(false);
  }
  flush(true);
  return { bytes: total, mime: "audio/pcm;rate=24000", rate: 24000 };
}

// ---------------------------------------------------------------- pictures

/** gpt-image-1's sizes; the nearest to the shape asked for. */
function imageSize(width, height) {
  if (!width || !height) return "1024x1024";
  const r = width / height;
  if (r > 1.2) return "1536x1024";
  if (r < 0.83) return "1024x1536";
  return "1024x1024";
}

/** A picture from words. Returns { buffer, mime: "image/png" }. */
async function imageGenerate(prompt, { width, height, quality = env("OPENAI_IMAGE_QUALITY", "high"), timeoutMs = 90_000 } = {}) {
  const j = await withImageModel(models.image, (model) => call("/images/generations", {
    body: { model, prompt: String(prompt).slice(0, 4000), n: 1, size: imageSize(width, height), quality, output_format: "png" },
    timeoutMs,
  }));
  return fromImageResponse(j);
}

/** A picture changed as instructed, keeping what the instruction keeps. images: [{buffer, mime}] */
async function imageEdit(prompt, images, { width, height, quality = env("OPENAI_IMAGE_QUALITY", "high"), inputFidelity = "", timeoutMs = 120_000 } = {}) {
  const j = await withImageModel(models.imageEdit, (model) => call("/images/edits", {
    form: editForm(model, prompt, images, { width, height, quality, inputFidelity }), timeoutMs,
  }));
  return fromImageResponse(j);
}

function editForm(model, prompt, images, { width, height, quality, inputFidelity }) {
  const form = new FormData();
  form.append("model", model);
  form.append("prompt", String(prompt).slice(0, 4000));
  form.append("n", "1");
  form.append("size", imageSize(width, height));
  form.append("quality", quality);
  // "high" keeps faces and fine detail of the FIRST image much closer to
  // the original. Only the gpt-image-1 family takes it: gpt-image-2 refuses
  // the whole request with 400 (measured 2026-12-03).
  if ((inputFidelity === "high" || inputFidelity === "low") && /^gpt-image-1/.test(model)) {
    form.append("input_fidelity", inputFidelity);
  }
  (images || []).slice(0, 4).forEach((im, i) => {
    const mime = /png/i.test(im.mime || "") ? "image/png" : /webp/i.test(im.mime || "") ? "image/webp" : "image/jpeg";
    form.append("image[]", new Blob([im.buffer], { type: mime }), `image-${i}.${mime.split("/")[1]}`);
  });
  return form;
}

function fromImageResponse(j) {
  const d = (j.data || [])[0];
  if (!d || !d.b64_json) throw new OpenAIError("openai image: no image in the answer", 0, JSON.stringify(j).slice(0, 200));
  const buffer = Buffer.from(d.b64_json, "base64");
  return { buffer, mime: "image/png" };
}

// ---------------------------------------------------------------- realtime

// Keep spoken replies concise by default; operators can raise this through
// OPENAI_RT_MAX_OUTPUT_TOKENS after measuring real voice-task usage.
function realtimeMaxOutputTokens() {
  // 4096 (client, 2026-11-05: "it gave half the information and stopped"):
  // these tokens include the AUDIO, so 512 cut any answer longer than about
  // a minute of speech in the middle of a sentence.
  const n = Math.round(Number(env("OPENAI_RT_MAX_OUTPUT_TOKENS", "4096")));
  return Number.isFinite(n) ? Math.max(128, Math.min(4096, n)) : 4096;
}

/**
 * A short-lived key the phone uses to open its own realtime voice session
 * (the app never sees OPENAI_API_KEY). Returns { value, expiresAt, model }.
 */
async function realtimeClientSecret({ voice, instructions = "", tools = [], model, language = "", silenceMs = 800, parallelTools = false, user = "" } = {}) {
  const m = model || models.realtime();
  // semantic_vad "auto" by default (the owner's session spec, 2026-10-02
  // night: "it responds before I finish talking"): the model judges whether
  // the sentence is finished, not just how long the pause was.
  // OPENAI_RT_VAD=server restores the timed pause (silenceMs).
  const turn = env("OPENAI_RT_VAD", "semantic") !== "server"
    // eagerness "low" (client, 2026-11-05: "before I complete my question
    // it interrupts in between"): the model waits for the speaker to have
    // clearly finished — a thinking pause mid-question no longer ends it.
    ? { type: "semantic_vad", eagerness: env("OPENAI_RT_EAGERNESS", "low"), create_response: true, interrupt_response: false }
    : {
        // 0.7 (2 Oct, "it even considers the background noises"): a TV or a
        // voice across the room stays under it; their own voice, near the
        // phone, does not.
        type: "server_vad", threshold: Number(env("OPENAI_RT_VAD_THRESHOLD", "0.7")), prefix_padding_ms: 300,
        // interrupt_response false (the owner, 2 Oct: "remove interruption
        // completely and add a button"): a voice in the room never cuts her
        // off; the phone's Interrupt button does (response.cancel).
        silence_duration_ms: Math.max(300, Math.min(2000, Number(silenceMs) || 800)), create_response: true, interrupt_response: false,
      };
  const lang = String(language || "").slice(0, 2).toLowerCase();
  const j = await call("/realtime/client_secrets", {
    body: {
      // A SHORT-LIVED KEY (2026-12-12): the phone opens its session the
      // moment the key arrives, so it only has to live that long. OpenAI's
      // default is 10 minutes; a key copied off a phone was usable that
      // long. The open session itself is not cut short by this.
      expires_after: { anchor: "created_at", seconds: realtimeKeyTtlSeconds() },
      session: {
        type: "realtime", model: m,
        // One instruction text: the realtime session has no turn layout.
        ...(instructions ? { instructions: joinSystem(instructions).slice(0, 60_000) } : {}),
        audio: {
          input: {
            format: { type: "audio/pcm", rate: 24000 },
            // The phone is held near the mouth; voices further off are damped.
            noise_reduction: { type: env("OPENAI_RT_NOISE", "near_field") },
            turn_detection: turn,
            // What the owner said, as text, so the phone can caption and log the turn.
            // ALWAYS their language, English included (2026-10-02: the client
            // switched to English, the hint went, and "Mr. Shankar Bhat" came
            // back in Urdu script). Never a language they do not speak.
            transcription: {
              model: env("OPENAI_RT_STT_MODEL", "gpt-4o-mini-transcribe"),
              ...(/^[a-z]{2}$/.test(lang) ? { language: lang } : {}),
              prompt: transcriptionHint(lang),
            },
          },
          output: { format: { type: "audio/pcm", rate: 24000 }, voice: VOICES.includes(String(voice || "")) ? voice : models.ttsVoice() },
        },
        output_modalities: ["audio"],
        include: ["item.input_audio_transcription.logprobs"],
        max_output_tokens: realtimeMaxOutputTokens(),
        ...(/^gpt-realtime-2/.test(m) ? { reasoning: { effort: env("OPENAI_RT_REASONING", "low") } } : {}),
        ...(tools.length ? {
          tools: toTools(tools).map((t) => ({ type: "function", ...t.function })),
          tool_choice: "auto",
          // Only a phone that answers every call of a response in one go
          // (build 154+); an older one would ask for two replies.
          parallel_tool_calls: Boolean(parallelTools),
        } : {}),
      },
    },
    // Per user, hashed: OpenAI's abuse checks see one person, not our whole key.
    ...(user ? { headers: { "OpenAI-Safety-Identifier": safetyId(user) } } : {}),
    timeoutMs: 15_000,
  });
  const value = j.value || (j.client_secret && j.client_secret.value) || "";
  if (!value) throw new OpenAIError("openai realtime: no client secret in the answer", 0, JSON.stringify(j).slice(0, 200));
  return { value, expiresAt: Number(j.expires_at || (j.client_secret && j.client_secret.expires_at) || 0), model: m };
}

/** Seconds a live-voice key stays usable: OPENAI_RT_KEY_TTL_S, 30-600, default 120. */
function realtimeKeyTtlSeconds() {
  const n = Math.round(Number(env("OPENAI_RT_KEY_TTL_S", "120")));
  return Number.isFinite(n) ? Math.max(30, Math.min(600, n)) : 120;
}

/** One person to OpenAI's abuse checks, never their id itself. */
function safetyId(user) {
  return require("crypto").createHash("sha256").update(String(user)).digest("hex").slice(0, 32);
}

/**
 * OPENAI'S OWN WEB SEARCH (2026-10-02, the owner: "the web search is not
 * working properly … use all the tools available"). One Responses call
 * searches, reads the pages and writes the answer with its sources — the
 * figures themselves, not a list of snippets for the brain to guess from.
 * Returns { text, sources: [{title, url}], queries, usage, model }.
 */
// A PERSON, A DOCTOR, A BUSINESS (client, 2026-11-05: asked about "Dr M. N.
// Rajendra Kumar of Mangalore", got half the facts): these need the pages
// read properly, so they search at "medium" depth; quick facts stay "low".
const DETAIL_QUERY = /\b(?:dr|doctor|adv|advocate|mr|mrs|ms|prof|shri|smt|who is|about|details?|profile|biography|clinic|hospital|company|firm|shop|restaurant|hotel|college|school)\b/i;

async function webSearch(query, { model, location, timeoutMs = 45_000 } = {}) {
  // "low" context: the facts arrive in about half the time (2 Oct, "need faster").
  const depth = DETAIL_QUERY.test(String(query || "")) ? env("OPENAI_SEARCH_CONTEXT_DETAIL", "medium") : env("OPENAI_SEARCH_CONTEXT", "low");
  const tool = { type: "web_search", search_context_size: depth };
  if (location && (location.city || location.country)) {
    tool.user_location = {
      type: "approximate", country: String(location.country || "IN").toUpperCase().slice(0, 2),
      ...(location.city ? { city: String(location.city).slice(0, 60) } : {}),
      ...(location.region ? { region: String(location.region).slice(0, 60) } : {}),
      timezone: String(location.timezone || env("SEARCH_TIMEZONE", "Asia/Kolkata")),
    };
  }
  const j = await call("/responses", {
    body: {
      model: model || models.search(),
      tools: [tool],
      tool_choice: { type: "web_search" },
      include: ["web_search_call.action.sources"],
      instructions:
        `Today is ${new Date().toLocaleDateString("en-IN", { timeZone: env("SEARCH_TIMEZONE", "Asia/Kolkata"), dateStyle: "full" })}. ` +
        "Answer only from the pages you found, never from memory. " +
        "Answer the question directly from what you find — the figures, names, times and dates. Give the " +
        "COMPLETE answer: for a person, everything the pages say (full name, qualifications, specialty or " +
        "profession, where they work, address, consulting timings, phone, notable facts); for a business " +
        "or place, the same. If the pages describe more than one person with that name, say which is which. " +
        "Plain sentences, no headings or bullet points, as long as the facts need. Prefer today's information for " +
        "anything that changes (prices, timings, news, weather, availability). If the web does not say, " +
        "say so in one line; never guess a figure.",
      input: String(query || "").slice(0, 600),
    },
    timeoutMs,
  });
  let text = "";
  const sources = [];
  const queries = [];
  for (const o of j.output || []) {
    if (o.type === "web_search_call") {
      const a = o.action || {};
      if (Array.isArray(a.queries)) queries.push(...a.queries);
      else if (a.query) queries.push(a.query);
      for (const src of a.sources || []) if (src && src.url) sources.push({ title: src.title || hostOf(src.url), url: src.url });
    } else if (o.type === "message") {
      for (const c of o.content || []) {
        if (c.type !== "output_text") continue;
        text += c.text || "";
        for (const an of c.annotations || []) {
          if (an.type === "url_citation" && an.url) sources.push({ title: an.title || hostOf(an.url), url: an.url });
        }
      }
    }
  }
  // The inline "([site](url))" markers read badly aloud; the sources carry them.
  text = text
    .replace(/\s*\((?:\[[^\]]*\]\([^)\s]*\)(?:,\s*)?)+\)/g, "")
    .replace(/\[([^\]]+)\]\([^)\s]*\)/g, "$1")
    .replace(/[ \t]+\n/g, "\n")
    // Headings and bold marks would be read out ("hash hash Doctor…").
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const seen = new Set();
  const unique = [];
  for (const src of sources) {
    const url = src.url.replace(/([?&])utm_source=openai(&|$)/, (m, p, tail) => (tail ? p : "")).replace(/[?&]$/, "");
    if (seen.has(url)) continue;
    seen.add(url);
    unique.push({ title: src.title, url });
  }
  return { text, sources: unique.slice(0, 8), queries, usage: j.usage || null, model: j.model || model || models.search() };
}
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return String(u); } };

// ---------------------------------------------------------------- the stand-by

/**
 * GEMINI WHEN OPENAI CANNOT ANSWER (owner, 2026-12-14; services/ai/gemini.js).
 * On 14 Dec the account ran out of credits and every reply failed. Now a
 * call OpenAI cannot answer at all is answered by Gemini instead:
 * out of credits, the key refused or missing, rate-limited, a server error
 * or no connection. Never on our own spend cap (BudgetError, 402) or a bad
 * request (400), and never after a streamed reply has begun (it would be
 * said twice). Once OpenAI is known to be out (credits or key), it is
 * skipped for STANDBY_HOLD_MS so each turn does not wait on a refusal first.
 */
const STANDBY_HOLD_MS = Number(process.env.AI_FALLBACK_HOLD_MS) || 120_000;
let outUntil = 0;
const gemini = () => require("./gemini");

function outOfService(e) {
  if (!e || e.name === "BudgetError" || e.status === 402) return false;
  const msg = `${e.message || ""} ${e.body || ""}`;
  return e.status === 0 || e.status === 401 || e.status === 403 ||
    (e.status === 429 && /insufficient_quota|no credits|billing|exceeded your current quota/i.test(msg));
}
function standbyHelps(e) {
  if (!e || e.name === "BudgetError" || e.status === 402) return false;
  if (outOfService(e)) return true;
  if (e.status === 429 || e.status === 500 || e.status === 502 || e.status === 503 || e.status === 529) return true;
  return e.name === "TypeError" && /fetch failed/i.test(String(e.message));
}

function withStandby(name, primary, { streams = false } = {}) {
  return async function (...args) {
    const sb = gemini();
    if (!sb.ready()) return primary(...args);
    if (Date.now() < outUntil) return sb[name](...args);
    let began = false;
    if (streams && args[0] && typeof args[0] === "object") {
      const o = args[0];
      const key0 = name === "chat" ? "onDelta" : "onChunk";
      const fwd = typeof o[key0] === "function" ? o[key0] : () => {};
      args[0] = { ...o, [key0]: (d) => { began = true; return fwd(d); } };
    }
    if (name === "speakStream" && args[1] && typeof args[1] === "object") {
      const fwd = typeof args[1].onChunk === "function" ? args[1].onChunk : () => {};
      args[1] = { ...args[1], onChunk: (b) => { began = true; return fwd(b); } };
    }
    try {
      return await primary(...args);
    } catch (e) {
      if (began || !standbyHelps(e)) throw e;
      if (outOfService(e)) outUntil = Date.now() + STANDBY_HOLD_MS;
      console.warn(`ai: openai ${name} failed (${e.status ?? e.name}) — answered by gemini`);
      return sb[name](...args);
    }
  };
}

module.exports = {
  ready, key, models, VOICES, OpenAIError, isBusy, busy: () => Date.now() < busyUntil,
  chat: withStandby("chat", chat, { streams: true }),
  transcribe: withStandby("transcribe", transcribe),
  speak: withStandby("speak", speak),
  speakStream: withStandby("speakStream", speakStream),
  standbyHelps, outOfService, _resetStandby: () => { outUntil = 0; },
  // OpenAI known to be out (credits or key) — live voice is refused at once.
  isOut: () => Date.now() < outUntil,
  noteOut: (e) => { if (outOfService(e)) outUntil = Date.now() + STANDBY_HOLD_MS; },
  imageGenerate, imageEdit, realtimeClientSecret, ACCENT, webSearch, plausibleTranscript,
  // for tests
  fromSimple, fromContents, toTools, wavWrap, imageSize, TURN_MARK, splitSystem, joinSystem, placeTurnContext, cacheKeyFor,
};
