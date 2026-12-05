/**
 * PROMPT CACHING — `npm run test:prompt-cache`. No database, no network.
 *
 * OpenAI caches a request up to the first byte that differs, laid out as
 * system prompt, tools, messages (measured 2026-12-03). These check that
 * what changes every turn is kept out of that prefix: the turn's context
 * goes next to the newest user message, tools keep one order, and each
 * user's requests carry the same anonymous cache key.
 */
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgres://test:test@localhost:5432/test";
const assert = require("assert");
const openai = require("../src/services/ai/openai");

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1; }
}

const RULES = "You are the assistant. ".repeat(50);
const sys = (clock) => `${RULES}${openai.TURN_MARK}Current time ${clock}. THIS TURN: be brief.`;
const contents = (n) => {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push({ role: "user", parts: [{ text: `question ${i}` }] });
    out.push({ role: "model", parts: [{ text: `answer ${i}` }] });
  }
  out.push({ role: "user", parts: [{ text: "newest" }] });
  return out;
};

console.log("\nprompt caching");

test("the system prompt keeps only the part that does not change", () => {
  const m = openai.placeTurnContext(openai.fromContents(sys("10:00"), contents(2)), sys("10:00"));
  assert.strictEqual(m[0].role, "system");
  assert.strictEqual(m[0].content, RULES.trimEnd());
  assert.ok(!m[0].content.includes("Current time"));
});

test("the turn's context sits just before the newest user message", () => {
  const m = openai.placeTurnContext(openai.fromContents(sys("10:00"), contents(2)), sys("10:00"));
  const last = m.length - 1;
  assert.deepStrictEqual([m[last - 1].role, m[last].role], ["system", "user"]);
  assert.match(m[last - 1].content, /Current time 10:00/);
  assert.strictEqual(m[last].content, "newest");
});

test("two turns a minute apart share everything up to the newest message", () => {
  const a = openai.placeTurnContext(openai.fromContents(sys("10:00"), contents(3)), sys("10:00"));
  const b = openai.placeTurnContext(openai.fromContents(sys("10:01"), contents(3)), sys("10:01"));
  const prefix = (m) => JSON.stringify(m.slice(0, m.length - 2));
  assert.strictEqual(prefix(a), prefix(b));
});

test("after a tool call the context stays before the turn's user message", () => {
  const c = contents(1);
  c.push({ role: "model", parts: [{ functionCall: { name: "get_weather", args: {} } }] });
  c.push({ role: "user", parts: [{ functionResponse: { name: "get_weather", response: { ok: true } } }] });
  const m = openai.placeTurnContext(openai.fromContents(sys("10:00"), c), sys("10:00"));
  const i = m.findIndex((x) => x.role === "system" && /Current time/.test(x.content));
  assert.strictEqual(m[i + 1].content, "newest");
  assert.strictEqual(m[m.length - 1].role, "tool");
});

test("a prompt without the mark is sent exactly as before", () => {
  const m = openai.placeTurnContext(openai.fromSimple("plain rules", [{ role: "user", content: "hi" }]), "plain rules");
  assert.deepStrictEqual(m, [{ role: "system", content: "plain rules" }, { role: "user", content: "hi" }]);
});

test("live voice gets one instruction text with no mark left in it", () => {
  const joined = openai.joinSystem(sys("10:00"));
  assert.ok(!joined.includes("THIS TURN'S CONTEXT"));
  assert.match(joined, /Current time 10:00/);
});

test("each user has one anonymous cache key; no user, no key", () => {
  const k = openai.cacheKeyFor(42);
  assert.strictEqual(k, openai.cacheKeyFor(42));
  assert.notStrictEqual(k, openai.cacheKeyFor(43));
  assert.ok(!k.includes("42") || k.length > 3);
  assert.match(k, /^u[0-9a-f]{20}$/);
  assert.strictEqual(openai.cacheKeyFor(null), undefined);
});

test("tools keep one order: core first in fixed order, then by name", () => {
  const ctx = require("../src/ai/context");
  const order = ctx._stableToolOrder;
  const pick = (names) => order(names.map((name) => ({ name }))).map((d) => d.name);
  const a = pick(["zeta_tool", "web_search", "alpha_tool", "end_conversation"]);
  const b = pick(["alpha_tool", "end_conversation", "zeta_tool", "web_search"]);
  assert.deepStrictEqual(a, b);
  assert.deepStrictEqual(a, ["end_conversation", "web_search", "alpha_tool", "zeta_tool"]);
});

console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
