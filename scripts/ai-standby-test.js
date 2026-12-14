/**
 * GEMINI STANDS IN WHEN OPENAI CANNOT ANSWER — `npm run test:ai-standby`.
 * No network: both providers are played by a fake fetch.
 */
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgres://test:test@127.0.0.1:1/none";
process.env.JWT_SECRET = process.env.JWT_SECRET || "ai-standby-test-secret-0000000000001";
process.env.OPENAI_API_KEY = "sk-test";
process.env.GEMINI_API_KEY = "gm-test";
for (const k of ["AI_BUDGET_USD_DAY", "AI_BUDGET_USD_USER_DAY", "AI_FALLBACK"]) delete process.env[k];
const assert = require("assert");
const openai = require("../src/services/ai/openai");
const gemini = require("../src/services/ai/gemini");

let passed = 0;
async function test(name, fn) {
  openai._resetStandby();
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); process.exitCode = 1; }
}

const QUOTA = JSON.stringify({ error: { code: "insufficient_quota", message: "You exceeded your current quota, please check your plan and billing details." } });
let openaiReply = () => new Response(QUOTA, { status: 429 });
let geminiSeen = [];
let openaiSeen = 0;
const sse = (objs) => new Response(objs.map((o) => `data: ${JSON.stringify(o)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
const PCM = Buffer.alloc(9600, 1);
global.fetch = async (url, init) => {
  url = String(url);
  if (url.startsWith("https://api.openai.com")) { openaiSeen++; return openaiReply(url, init); }
  if (url.startsWith("https://generativelanguage.googleapis.com")) {
    const body = JSON.parse(init.body);
    assert.strictEqual(init.headers["x-goog-api-key"], "gm-test");
    geminiSeen.push({ url, body });
    if (/tts/.test(url)) return Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/L16;codec=pcm;rate=24000", data: PCM.toString("base64") } }] } }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 50 } });
    if (/streamGenerateContent/.test(url)) return sse([
      { candidates: [{ content: { parts: [{ text: "Hello " }] } }] },
      { candidates: [{ content: { parts: [{ text: "Sir." }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3 } },
    ]);
    const audio = body.contents[0].parts.some((p) => p.inlineData && /audio/.test(p.inlineData.mimeType));
    if (audio) return Response.json({ candidates: [{ content: { parts: [{ text: "remind me at five" }] } }] });
    if (body.tools) return Response.json({ candidates: [{ content: { parts: [{ functionCall: { name: "set_reminder", args: { at: "17:00" } } }] }, finishReason: "STOP" }] });
    return Response.json({ candidates: [{ content: { parts: [{ text: "Hello Sir." }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3 } });
  }
  throw new Error("unexpected fetch " + url);
};

(async () => {
  console.log("\nai stand-by");

  await test("out of OpenAI credits: the reply comes from Gemini", async () => {
    geminiSeen = [];
    const out = await openai.chat({ messages: [{ role: "user", content: "hi" }], system: "Be brief." });
    assert.strictEqual(out.text, "Hello Sir.");
    assert.strictEqual(out.provider, "gemini");
    assert.match(geminiSeen[0].url, /gemini-2\.5-flash:generateContent$/);
    assert.strictEqual(geminiSeen[0].body.systemInstruction.parts[0].text, "Be brief.");
    assert.deepStrictEqual(geminiSeen[0].body.contents, [{ role: "user", parts: [{ text: "hi" }] }]);
  });

  await test("then OpenAI is skipped for a while, so no turn waits on a refusal", async () => {
    await openai.chat({ messages: [{ role: "user", content: "hi" }] });
    const before = openaiSeen;
    await openai.chat({ messages: [{ role: "user", content: "again" }] });
    assert.strictEqual(openaiSeen, before);
  });

  await test("live voice is refused at once while OpenAI is out, and again once it is back", async () => {
    assert.strictEqual(openai.isOut(), false);
    openai.noteOut(Object.assign(new Error("x"), { status: 429, body: QUOTA }));
    assert.strictEqual(openai.isOut(), true);
    openai._resetStandby();
    openai.noteOut(Object.assign(new Error("x"), { status: 503 }));
    assert.strictEqual(openai.isOut(), false, "a passing outage does not");
  });

  await test("tools: the declarations go across and the call comes back", async () => {
    geminiSeen = [];
    const out = await openai.chat({
      contents: [{ role: "user", parts: [{ text: "remind me at five" }] }],
      declarations: [{ name: "set_reminder", description: "Sets one", parameters: { type: "object", properties: { at: { type: ["string", "null"], description: "when" } }, required: ["at", "gone"], additionalProperties: false } }],
    });
    assert.strictEqual(out.functionCalls[0].name, "set_reminder");
    assert.deepStrictEqual(out.functionCalls[0].args, { at: "17:00" });
    assert.ok(out.functionCalls[0].id);
    const p = geminiSeen[0].body.tools[0].functionDeclarations[0].parameters;
    assert.deepStrictEqual(p, { type: "OBJECT", properties: { at: { type: "STRING", nullable: true, description: "when" } }, required: ["at"] });
  });

  await test("streaming: the words arrive in pieces, as from OpenAI", async () => {
    const got = [];
    const out = await openai.chat({ messages: [{ role: "user", content: "hi" }], stream: true, onDelta: (d) => got.push(d) });
    assert.deepStrictEqual(got, ["Hello ", "Sir."]);
    assert.strictEqual(out.text, "Hello Sir.");
  });

  await test("hearing: a recording is written down by Gemini", async () => {
    const out = await openai.transcribe(Buffer.alloc(3200), "audio/pcm;rate=16000", { hint: "kn" });
    assert.strictEqual(out.text, "remind me at five");
    const sent = geminiSeen[geminiSeen.length - 1].body.contents[0].parts;
    assert.strictEqual(sent[0].inlineData.mimeType, "audio/wav");
    assert.match(sent[1].text, /Kannada/);
  });

  await test("speaking: Gemini's voice, as 24 kHz PCM, whole and in pieces", async () => {
    const one = await openai.speak("Hello Sir.", { voice: "marin", instructions: "warm" });
    assert.strictEqual(one.mime, "audio/pcm;rate=24000");
    assert.strictEqual(one.buffer.length, PCM.length);
    const last = geminiSeen[geminiSeen.length - 1];
    assert.match(last.url, /tts:generateContent$/);
    assert.strictEqual(last.body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, "Kore");
    assert.match(last.body.contents[0].parts[0].text, /^Say this in a warm manner: Hello Sir\.$/);
    const pieces = [];
    const s = await openai.speakStream("Hello Sir.", { voice: "cedar", onChunk: (b) => pieces.push(b) });
    assert.strictEqual(s.bytes, PCM.length);
    assert.strictEqual(Buffer.concat(pieces).length, PCM.length);
    assert.strictEqual(geminiSeen[geminiSeen.length - 1].body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, "Charon");
  });

  await test("a busy or broken OpenAI (429, 5xx, no connection) also falls back; OpenAI is tried again next time", async () => {
    for (const make of [() => new Response("{}", { status: 503 }), () => new Response("{\"error\":{\"code\":\"rate_limit_exceeded\"}}", { status: 429 }), () => { throw new TypeError("fetch failed"); }]) {
      openai._resetStandby();
      openaiReply = make;
      const before = openaiSeen;
      const out = await openai.chat({ messages: [{ role: "user", content: "hi" }] });
      assert.strictEqual(out.provider, "gemini");
      assert.ok(openaiSeen > before);
      const again = openaiSeen;
      await openai.chat({ messages: [{ role: "user", content: "hi" }] });
      assert.ok(openaiSeen > again, "a passing problem does not hold OpenAI off");
    }
  });

  await test("a bad request is not hidden: it fails as before", async () => {
    openaiReply = () => new Response("{\"error\":{\"message\":\"bad\"}}", { status: 400 });
    geminiSeen = [];
    await assert.rejects(openai.chat({ messages: [{ role: "user", content: "hi" }] }), (e) => e.status === 400);
    assert.strictEqual(geminiSeen.length, 0);
  });

  await test("our own spend cap is respected: no fallback past it", async () => {
    const e = Object.assign(new Error("cap"), { name: "BudgetError", status: 402 });
    assert.strictEqual(openai.standbyHelps(e), false);
    assert.strictEqual(openai.outOfService(e), false);
  });

  await test("a reply already being spoken is never started again", async () => {
    openaiReply = () => {
      let n = 0;
      return new Response(new ReadableStream({
        pull(c) {
          if (n++ === 0) c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n'));
          else c.error(new TypeError("fetch failed"));
        },
      }), { status: 200 });
    };
    geminiSeen = [];
    const got = [];
    await assert.rejects(openai.chat({ messages: [{ role: "user", content: "hi" }], stream: true, onDelta: (d) => got.push(d) }));
    assert.deepStrictEqual(got, ["Hel"]);
    assert.strictEqual(geminiSeen.length, 0);
  });

  await test("with OpenAI working, Gemini is never asked", async () => {
    openaiReply = () => Response.json({ choices: [{ message: { content: "From OpenAI." }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
    geminiSeen = [];
    const out = await openai.chat({ messages: [{ role: "user", content: "hi" }] });
    assert.strictEqual(out.text, "From OpenAI.");
    assert.strictEqual(geminiSeen.length, 0);
  });

  await test("without GEMINI_API_KEY, or with AI_FALLBACK=off, nothing changes", async () => {
    openaiReply = () => new Response(QUOTA, { status: 429 });
    delete process.env.GEMINI_API_KEY;
    await assert.rejects(openai.chat({ messages: [{ role: "user", content: "hi" }] }), (e) => e.status === 429);
    process.env.GEMINI_API_KEY = "gm-test";
    process.env.AI_FALLBACK = "off";
    await assert.rejects(openai.chat({ messages: [{ role: "user", content: "hi" }] }), (e) => e.status === 429);
    delete process.env.AI_FALLBACK;
    assert.strictEqual(gemini.ready(), true);
  });

  console.log(`\nai-standby: ${passed} passed`);
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
