/**
 * GEMINI, THE STAND-BY PROVIDER (owner, 2026-12-14).
 *
 * OpenAI is the provider (services/ai/openai.js). When it cannot answer at
 * all (the account out of credits, the key refused, the service down) the
 * same request is answered here, so the assistant still listens, thinks
 * and speaks instead of going silent. On 14 Dec the OpenAI account ran out
 * of credits and every reply failed until it was topped up.
 *
 * Same contracts as openai.js: chat → { text, functionCalls, usage, model,
 * ms, finish }; transcribe → { text, language }; speak → 24 kHz 16-bit
 * PCM; speakStream → the same in pieces. Gemini's content shape is what
 * the tool loop and the phone already speak, so it passes through.
 *
 *   GEMINI_API_KEY          the key (Google AI Studio). Unset: no stand-by.
 *   AI_FALLBACK=off         turns the stand-by off with the key in place.
 *   GEMINI_MODEL            replies (default gemini-2.5-flash)
 *   GEMINI_TTS_MODEL        speech (default gemini-2.5-flash-preview-tts)
 *
 * The spend caps (ops/budget.js) apply here too, and what it costs is
 * recorded in ai_spend under provider "gemini".
 */
const spend = require("../../ops/spend");

const BASE = () => String(process.env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta").replace(/\/$/, "");
const key = () => String(process.env.GEMINI_API_KEY || "").trim();
const ready = () => Boolean(key()) && !/^(off|0|false|no)$/i.test(String(process.env.AI_FALLBACK || "").trim());

function env(name, dflt) {
  const v = String(process.env[name] || "").trim();
  return v && /^[a-z0-9.:_-]+$/i.test(v) ? v : dflt;
}
const models = {
  chat: () => env("GEMINI_MODEL", "gemini-2.5-flash"),
  tts: () => env("GEMINI_TTS_MODEL", "gemini-2.5-flash-preview-tts"),
};

// USD per million tokens (Google's list prices, Dec 2026); an estimate for
// the spend meter, not a bill. GEMINI_PRICE_IN / _OUT override the chat model's.
const PRICES = {
  "gemini-2.5-flash": { input: 0.30, output: 2.50 },
  "gemini-2.5-flash-preview-tts": { input: 0.50, output: 10.0 },
};
function costOf(model, usage) {
  const p = PRICES[model] || PRICES["gemini-2.5-flash"];
  const pin = Number(process.env.GEMINI_PRICE_IN) || p.input;
  const pout = Number(process.env.GEMINI_PRICE_OUT) || p.output;
  const input = Number(usage?.promptTokenCount) || 0;
  const output = (Number(usage?.candidatesTokenCount) || 0) + (Number(usage?.thoughtsTokenCount) || 0);
  return { input, output, usd: (input * pin + output * pout) / 1e6 };
}
function meter(feature, model, usage) {
  const c = costOf(model, usage);
  spend.record({ provider: "gemini", feature, model, tokens: { input: c.input, output: c.output }, cost: c.usd });
}

class GeminiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = "GeminiError";
    this.status = status;
    this.body = String(body || "").slice(0, 600);
  }
}

async function call(path, body, { timeoutMs = 30_000, stream = false } = {}) {
  if (!key()) throw new GeminiError("GEMINI_API_KEY is not set", 0, "");
  await require("../../ops/budget").check({ path: `/gemini${path}` });
  const r = await fetch(`${BASE()}${path}${stream ? "?alt=sse" : ""}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": key() },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(Math.max(1000, timeoutMs)),
  });
  if (!r.ok) {
    const text = await r.text().catch(() => "");
    throw new GeminiError(`gemini ${path} ${r.status}: ${text.slice(0, 300) || "(empty body)"}`, r.status, text);
  }
  return stream ? r : r.json();
}

// ---------------------------------------------------------------- shapes

/** JSON Schema (the tool registry's) → the subset Gemini accepts. */
const SCHEMA_KEYS = new Set(["type", "format", "description", "nullable", "enum", "maxItems", "minItems",
  "properties", "required", "items", "minimum", "maximum", "anyOf", "title", "minLength", "maxLength", "pattern"]);
function toSchema(s) {
  if (!s || typeof s !== "object") return { type: "OBJECT", properties: {} };
  const o = {};
  for (const [k, v] of Object.entries(s)) if (SCHEMA_KEYS.has(k)) o[k] = v;
  let t = s.type;
  if (Array.isArray(t)) {
    if (t.includes("null")) o.nullable = true;
    t = t.find((x) => x !== "null");
  }
  if (typeof t === "string") o.type = t.toUpperCase();
  if (o.properties && typeof o.properties === "object") {
    o.properties = Object.fromEntries(Object.entries(o.properties).map(([k, v]) => [k, toSchema(v)]));
    if (!o.type) o.type = "OBJECT";
    if (!Object.keys(o.properties).length && o.type === "OBJECT") delete o.properties;
  }
  if (o.items) o.items = toSchema(o.items);
  if (Array.isArray(o.anyOf)) o.anyOf = o.anyOf.map(toSchema);
  if (Array.isArray(o.required) && o.properties) o.required = o.required.filter((r) => r in o.properties);
  if (Array.isArray(o.enum)) o.enum = o.enum.map(String);
  return o;
}

function toDeclarations(declarations) {
  return (declarations || []).filter((d) => d && d.name).map((d) => {
    const params = d.parameters || d.inputSchema;
    const out = { name: String(d.name), description: String(d.description || "").slice(0, 1024) };
    const schema = params ? toSchema(params) : null;
    if (schema && schema.properties) out.parameters = schema;
    return out;
  });
}

/** The simple shape [{ role, content, images }] → Gemini contents (+ any system lines). */
function fromSimple(messages) {
  const contents = [];
  const system = [];
  for (const m of messages || []) {
    if (m.role === "system") { system.push(String(m.content ?? "")); continue; }
    const role = m.role === "assistant" ? "model" : "user";
    const media = Array.isArray(m.images) ? m.images.filter((i) => i && i.data) : [];
    const parts = [
      ...media.map((i) => ({ inlineData: { mimeType: i.mime || "image/jpeg", data: i.data } })),
      { text: String(m.content ?? "") },
    ];
    contents.push({ role, parts });
  }
  return { contents, system: system.join("\n\n") };
}

/** Our contents as they are, minus what Gemini refuses: empty parts, our own ids on calls. */
function cleanContents(contents) {
  return (contents || []).map((c) => ({
    role: c.role === "model" ? "model" : "user",
    parts: (Array.isArray(c.parts) ? c.parts : []).filter((p) => p && (
      (typeof p.text === "string" && p.text.length) || p.functionCall || p.functionResponse || p.inlineData || p.inline_data)),
  })).filter((c) => c.parts.length);
}

function requestOf({ messages, contents, system, json, schema, declarations, temperature, maxTokens }) {
  let sys = String(system || "");
  let body;
  if (contents) body = { contents: cleanContents(contents) };
  else {
    const s = fromSimple(messages);
    body = { contents: s.contents };
    if (s.system) sys = sys ? `${sys}\n\n${s.system}` : s.system;
  }
  if (!body.contents.length) body.contents = [{ role: "user", parts: [{ text: "Hello." }] }];
  if (sys.trim()) body.systemInstruction = { parts: [{ text: sys }] };
  const decl = toDeclarations(declarations);
  if (decl.length) body.tools = [{ functionDeclarations: decl }];
  const gen = { thinkingConfig: { thinkingBudget: 0 } };
  if (typeof temperature === "number") gen.temperature = temperature;
  if (maxTokens) gen.maxOutputTokens = maxTokens;
  if (json) {
    gen.responseMimeType = "application/json";
    if (schema) gen.responseSchema = toSchema(schema);
  }
  body.generationConfig = gen;
  return body;
}

function partsOf(j) {
  const c = (j && j.candidates && j.candidates[0]) || {};
  return { parts: (c.content && Array.isArray(c.content.parts)) ? c.content.parts : [], finish: c.finishReason || "" };
}

let callN = 0;
function callsOf(parts) {
  return parts.filter((p) => p.functionCall && p.functionCall.name).map((p) => ({
    name: p.functionCall.name, args: p.functionCall.args || {}, id: p.functionCall.id || `gcall_${++callN}`,
  }));
}
const textOfParts = (parts) => parts.filter((p) => typeof p.text === "string" && !p.thought).map((p) => p.text).join("");

// ---------------------------------------------------------------- chat

async function chat(opts = {}) {
  const started = Date.now();
  const model = models.chat();
  const body = requestOf(opts);
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 30_000;
  if (!opts.stream) {
    const j = await call(`/models/${model}:generateContent`, body, { timeoutMs });
    const { parts, finish } = partsOf(j);
    meter("chat", model, j.usageMetadata);
    return { text: textOfParts(parts).trim(), functionCalls: callsOf(parts), usage: j.usageMetadata || null, model, ms: Date.now() - started, finish, provider: "gemini" };
  }
  const r = await call(`/models/${model}:streamGenerateContent`, body, { timeoutMs, stream: true });
  const onDelta = typeof opts.onDelta === "function" ? opts.onDelta : () => {};
  const decoder = new TextDecoder();
  const reader = r.body.getReader();
  let buf = "";
  let text = "";
  let usage = null;
  let finish = "";
  const calls = [];
  const take = (line) => {
    if (!line.startsWith("data:")) return;
    let j;
    try { j = JSON.parse(line.slice(5).trim()); } catch (_) { return; }
    if (j.usageMetadata) usage = j.usageMetadata;
    const p = partsOf(j);
    if (p.finish) finish = p.finish;
    const t = textOfParts(p.parts);
    if (t) {
      text += t;
      try { onDelta(t); } catch (_) { /* a listener's problem */ }
    }
    calls.push(...callsOf(p.parts));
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
  meter("chat", model, usage);
  return { text: text.trim(), functionCalls: calls, usage, model, ms: Date.now() - started, finish, provider: "gemini" };
}

// ---------------------------------------------------------------- hearing and speaking

const LANG = { en: "English", hi: "Hindi", kn: "Kannada", ml: "Malayalam", ta: "Tamil", te: "Telugu", mr: "Marathi", bn: "Bengali", gu: "Gujarati" };

function wavWrap(pcm, rate = 16000) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVE", 8); h.write("fmt ", 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

async function transcribe(buffer, mime, { language = "", hint = "", timeoutMs = 60_000 } = {}) {
  let m = String(mime || "audio/wav").toLowerCase();
  let data = buffer;
  if (/pcm|l16|raw/.test(m)) {
    data = wavWrap(buffer, Number((/rate=(\d+)/.exec(m) || [])[1]) || 16000);
    m = "audio/wav";
  }
  const lang = String(language || hint || "").slice(0, 2).toLowerCase();
  const said = LANG[lang] ? ` It is most likely in ${LANG[lang]}; write it in that language's own script.` : "";
  const model = models.chat();
  const j = await call(`/models/${model}:generateContent`, {
    contents: [{ role: "user", parts: [
      { inlineData: { mimeType: m.split(";")[0], data: Buffer.from(data).toString("base64") } },
      { text: `Write down exactly what is said in this recording, and nothing else.${said} If nothing is said, reply with nothing at all.` },
    ] }],
    generationConfig: { temperature: 0, thinkingConfig: { thinkingBudget: 0 } },
  }, { timeoutMs });
  meter("transcribe", model, j.usageMetadata);
  const text = textOfParts(partsOf(j).parts).trim().replace(/^["“]|["”]$/g, "");
  return { text, language: lang };
}

// OpenAI's voices → the nearest of Gemini's (a woman's voice for hers, a man's for his).
const MALE = new Set(["ash", "echo", "onyx", "verse", "cedar", "ballad", "fable"]);
function geminiVoice(voice) {
  const v = String(voice || "").toLowerCase();
  return MALE.has(v) ? env("GEMINI_TTS_VOICE_MALE", "Charon") : env("GEMINI_TTS_VOICE", "Kore");
}

async function speak(text, { voice, instructions = "", timeoutMs = 90_000 } = {}) {
  const words = String(text || "").slice(0, 4000);
  const how = String(instructions || "").replace(/\s+/g, " ").trim().slice(0, 200);
  const model = models.tts();
  const j = await call(`/models/${model}:generateContent`, {
    contents: [{ role: "user", parts: [{ text: how ? `Say this in a ${how} manner: ${words}` : words }] }],
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: geminiVoice(voice) } } },
    },
  }, { timeoutMs });
  meter("speech", model, j.usageMetadata);
  const part = partsOf(j).parts.find((p) => p.inlineData || p.inline_data);
  const d = part && (part.inlineData || part.inline_data);
  if (!d || !d.data) throw new GeminiError("gemini speech: no audio in the answer", 502, "");
  return { buffer: Buffer.from(d.data, "base64"), mime: "audio/pcm;rate=24000", rate: 24000 };
}

async function speakStream(text, { voice, instructions = "", onChunk = () => {}, timeoutMs = 90_000, chunkBytes = 19_200 } = {}) {
  const out = await speak(text, { voice, instructions, timeoutMs });
  const b = out.buffer.subarray(0, out.buffer.length - (out.buffer.length % 2));
  for (let i = 0; i < b.length; i += chunkBytes) onChunk(Buffer.from(b.subarray(i, i + chunkBytes)));
  return { bytes: b.length, mime: out.mime, rate: out.rate };
}

module.exports = { ready, models, chat, transcribe, speak, speakStream, GeminiError, toSchema, toDeclarations, requestOf, geminiVoice };
