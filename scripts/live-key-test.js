/**
 * THE LIVE-VOICE KEY — `npm run test:live-key`.
 * The key the phone opens its voice session with lives only as long as it
 * must (OPENAI_RT_KEY_TTL_S, 30-600 s, default 120), and the tool list a
 * phone sends is bounded in count and size. No request leaves: fetch is
 * replaced and the body OpenAI would receive is inspected.
 *
 * Needs a THROWAWAY database in DATABASE_URL (the spend check reads it);
 * without one it says so and passes.
 */
const hasDb = Boolean(process.env.DATABASE_URL);
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgres://test:test@localhost:5432/test";
process.env.JWT_SECRET = process.env.JWT_SECRET || "live-key-test-secret-live-key-test-0001";
process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.OPENAI_API_KEY = "sk-test-not-real";
const assert = require("assert");

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); process.exitCode = 1; }
}

(async () => {
  console.log("\nlive-voice key");
  const routes = require("../src/ai/routes");

  await test("the phone's tools are kept as sent when within bounds", () => {
    const tools = Array.from({ length: 40 }, (_, i) => ({ type: "function", function: { name: `t${i}`, parameters: {} } }));
    assert.deepStrictEqual(routes.liveTools(tools), tools);
    assert.deepStrictEqual(routes.liveTools(undefined), []);
    assert.deepStrictEqual(routes.liveTools("tools"), []);
    assert.deepStrictEqual(routes.liveTools([null, 3, "x", tools[0]]), [tools[0]]);
  });

  await test("too many tools, or too large, are cut, never refused", () => {
    const many = Array.from({ length: 500 }, (_, i) => ({ name: `t${i}` }));
    assert.strictEqual(routes.liveTools(many).length, 200);
    const fat = Array.from({ length: 10 }, (_, i) => ({ name: `t${i}`, description: "x".repeat(60_000) }));
    const kept = routes.liveTools(fat);
    assert.ok(kept.length >= 1 && kept.length < 10, `kept ${kept.length}`);
    assert.ok(Buffer.byteLength(JSON.stringify(kept)) <= 256 * 1024 + 2);
  });

  if (!hasDb) { console.log(`\n${passed} passed (key part skipped: no DATABASE_URL)`); return; }
  const db = require("../src/db");
  await db.init();
  const openai = require("../src/services/ai/openai");
  const realFetch = global.fetch;
  const bodies = [];
  global.fetch = async (url, init) => {
    bodies.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ value: "ek_test", expires_at: 1 }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const ttlFor = async (env) => {
    if (env === undefined) delete process.env.OPENAI_RT_KEY_TTL_S; else process.env.OPENAI_RT_KEY_TTL_S = env;
    bodies.length = 0;
    const out = await openai.realtimeClientSecret({ voice: "marin", instructions: "hi", user: 7 });
    assert.strictEqual(out.value, "ek_test");
    const b = bodies.find((x) => x.url.endsWith("/realtime/client_secrets"));
    assert.ok(b, "the key request was made");
    assert.strictEqual(b.body.expires_after.anchor, "created_at");
    assert.ok(b.body.session && b.body.session.type === "realtime", "the session is still described");
    return b.body.expires_after.seconds;
  };

  try {
    await test("the key lives 2 minutes by default", async () => {
      assert.strictEqual(await ttlFor(undefined), 120);
    });
    await test("OPENAI_RT_KEY_TTL_S sets it, held between 30 s and 10 minutes", async () => {
      assert.strictEqual(await ttlFor("300"), 300);
      assert.strictEqual(await ttlFor("5"), 30);
      assert.strictEqual(await ttlFor("99999"), 600);
      assert.strictEqual(await ttlFor("soon"), 120);
    });
  } finally {
    global.fetch = realFetch;
    delete process.env.OPENAI_RT_KEY_TTL_S;
    await db.close();
  }
  console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
})().catch((e) => { console.error(e); process.exit(1); });
