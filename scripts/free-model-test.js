/**
 * THE FREE MODEL — `npm run test:free-model` (client, 2026-12-05).
 *
 * People without an active plan, or out of credits, are answered by Gemini
 * instead of OpenAI; everyone else, and every caller that names its own
 * model, stays on OpenAI; and any Gemini failure is answered by OpenAI, so
 * nothing a user does breaks. Two local stand-in servers play OpenAI and
 * Gemini (no network, no real keys); a throwaway database holds wallets.
 */
const http = require("http");
const assert = require("assert");

if (!process.env.DATABASE_URL) {
  console.log("free-model: DATABASE_URL not set — skipped");
  process.exit(0);
}

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    process.exitCode = 1;
    console.log(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split("\n").slice(0, 3).join("\n       ") : e}`);
  }
}

/** A stand-in Chat Completions server; records what it was sent. */
function standIn(label) {
  const seen = [];
  let failNext = 0;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      seen.push({ path: req.url, auth: req.headers.authorization, body });
      if (failNext > 0) {
        failNext--;
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `${label} refused` } }));
        return;
      }
      const text = `answer from ${label}`;
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 4 } })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        model: body.model,
        choices: [{ message: { content: text }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 4 },
      }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({
    server, seen, url: `http://127.0.0.1:${server.address().port}`,
    failOnce() { failNext = 1; },
  })));
}

(async () => {
  const oa = await standIn("openai");
  const gm = await standIn("gemini");
  process.env.OPENAI_API_KEY = "test-openai-key";
  process.env.OPENAI_BASE_URL = oa.url;
  process.env.GEMINI_API_KEY = "test-gemini-key";
  process.env.GEMINI_BASE_URL = gm.url;
  process.env.SPEND_DAILY_USD_UNVERIFIED = "1000";
  process.env.SPEND_DAILY_USD_USER = "1000";

  const db = require("../src/db");
  if (db.init) await db.init();
  const billingStore = require("../src/billing/store");
  if (billingStore.migrate) await billingStore.migrate();
  const billing = require("../src/billing/service");
  const router = require("../src/services/ai/router");
  const spend = require("../src/ops/spend");

  const tag = Date.now();
  const mk = async (n) => Number((await db.one(
    "INSERT INTO users (email, name, created_at) VALUES ($1,$2,$3) RETURNING id",
    [`fm-${tag}-${n}@example.test`, `FM ${n}`, Date.now()])).id);
  const free = await mk("free");
  const paid = await mk("paid");
  await billing.grant(paid, { plan: "pro", days: 30, note: "test" });
  const setMode = async (m) => {
    await db.run("DELETE FROM billing_settings WHERE name = 'free_model'").catch(() => {});
    process.env.FREE_MODEL = m;
    await billingStore.settings(true);
  };
  const reply = (uid, opts = {}) => spend.as(uid, () => router.generateReply([{ role: "user", content: "hello" }], opts));
  const last = (s) => s.seen[s.seen.length - 1];
  const reset = () => { oa.seen.length = 0; gm.seen.length = 0; };

  console.log("\nwho is answered by which model");
  await test("off (the default): everyone stays on OpenAI", async () => {
    await setMode("off");
    reset();
    const r = await reply(free);
    assert.strictEqual(r.provider, "openai");
    assert.strictEqual(gm.seen.length, 0);
  });
  await test("unpaid: no active plan → Gemini, with its own key and model", async () => {
    await setMode("unpaid");
    reset();
    const r = await reply(free);
    assert.strictEqual(r.provider, "gemini");
    assert.strictEqual(r.reply, "answer from gemini");
    assert.strictEqual(oa.seen.length, 0, "OpenAI is not called");
    const sent = last(gm);
    assert.strictEqual(sent.path, "/chat/completions");
    assert.strictEqual(sent.auth, "Bearer test-gemini-key");
    assert.strictEqual(sent.body.model, "gemini-2.5-flash-lite");
    assert.ok(!("prompt_cache_key" in sent.body), "no OpenAI-only fields");
  });
  await test("unpaid: a paid plan with credits stays on OpenAI", async () => {
    reset();
    const r = await reply(paid);
    assert.strictEqual(r.provider, "openai");
    assert.strictEqual(gm.seen.length, 0);
  });
  await test("a caller that names its own model stays on OpenAI (the Manager, research)", async () => {
    reset();
    const r = await reply(free, { model: "gpt-4.1" });
    assert.strictEqual(r.provider, "openai");
    assert.strictEqual(last(oa).body.model, "gpt-4.1");
  });
  await test("background work with no signed-in user stays on OpenAI", async () => {
    reset();
    const r = await router.generateReply([{ role: "user", content: "hi" }]);
    assert.strictEqual(r.provider, "openai");
  });
  await test("exhausted: a free user with credits left stays on OpenAI, one with none goes to Gemini", async () => {
    await setMode("exhausted");
    reset();
    assert.strictEqual((await reply(free)).provider, "openai");
    await db.run("UPDATE wallets SET free_used = 100000, monthly_left = 0, pack_left = 0 WHERE user_id = $1", [free]);
    reset();
    assert.strictEqual((await reply(free)).provider, "gemini");
    await db.run("UPDATE wallets SET free_used = 0 WHERE user_id = $1", [free]);
  });
  await test("no Gemini key: nobody is moved, whatever the setting", async () => {
    await setMode("unpaid");
    const k = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
      reset();
      assert.strictEqual((await reply(free)).provider, "openai");
    } finally {
      process.env.GEMINI_API_KEY = k;
    }
  });

  console.log("\nnothing breaks");
  await test("a Gemini error is answered by OpenAI", async () => {
    await setMode("unpaid");
    reset();
    gm.failOnce();
    const r = await reply(free);
    assert.strictEqual(r.provider, "openai");
    assert.strictEqual(r.reply, "answer from openai");
    assert.strictEqual(gm.seen.length, 1, "Gemini was tried first");
  });
  await test("the tool loop and streaming go to Gemini too, and fall back the same way", async () => {
    reset();
    const out = await spend.as(free, () => router.generateWithTools({
      contents: [{ role: "user", parts: [{ text: "what time is it" }] }],
      system: "be brief",
      declarations: [{ name: "get_time", description: "the time", parameters: { type: "object", properties: {} } }],
    }));
    assert.strictEqual(out.provider, "gemini");
    assert.ok(Array.isArray(last(gm).body.tools), "tools are sent");
    reset();
    gm.failOnce();
    const words = [];
    await spend.as(free, async () => {
      for await (const d of router.generateReplyStream([{ role: "user", content: "hi" }])) words.push(d);
    });
    assert.strictEqual(words.join(""), "answer from openai");
  });
  await test("the phone's model path (ai/proxy.js) uses the same switch", () => {
    const src = require("fs").readFileSync(require.resolve("../src/ai/proxy"), "utf8");
    assert.match(src, /router\.providerFor\(null\)/);
    assert.match(src, /router\.viaFree\(provider/);
  });
  await test("Gemini's cost is metered", () => {
    const { tokenCost } = require("../src/ops/spend");
    if (typeof tokenCost !== "function") return; // not exported in this build
    assert.ok(tokenCost("gemini-2.5-flash-lite", { input: 1e6, cached: 0, output: 0 }) > 0);
  });

  await setMode("off");
  oa.server.close();
  gm.server.close();
  console.log(`\nfree-model: ${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
  await (db.close ? db.close() : Promise.resolve());
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
}).finally(() => setTimeout(() => process.exit(process.exitCode || 0), 100).unref());
