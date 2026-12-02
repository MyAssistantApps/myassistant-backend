/**
 * THE MANAGER AGENT — `npm run test:manager`.
 *
 * Pins agents/manager.js:
 *   (a) every specialist's toolkit names real registered tools, and the
 *       ESSENTIAL set does too — a renamed tool must fail here, not
 *       silently vanish from a specialist;
 *   (b) cue words route ordinary requests to the right specialists,
 *       several at once for a request with several parts;
 *   (c) a follow-up ("yes", "do it") keeps the previous turn's specialists,
 *       and only within the carry window;
 *   (d) the tool list: MUST and ESSENTIAL first, then the toolkits, then
 *       the old selection, capped — and with no specialist, the old
 *       selection untouched;
 *   (e) skips: a shortcut, an app note, empty text, AI_MANAGER=off;
 *   (f) the model step is never reached without a key, and short chat
 *       never asks it.
 *
 * No database and no network: the model is never called here.
 */
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgres://x:y@127.0.0.1:1/z";
process.env.JWT_SECRET = process.env.JWT_SECRET || "manager-test-0123456789012345678901234567";
process.env.NODE_ENV = process.env.NODE_ENV || "test";
delete process.env.OPENAI_API_KEY;
delete process.env.AI_MANAGER;

const assert = require("assert");
require("../src/agents/runtime"); // registers the built-in tools
const registry = require("../src/tools/registry");
const manager = require("../src/agents/manager");

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    process.exitCode = 1;
    console.error(`FAIL  ${name}\n      ${e.message}`);
  }
}

(async () => {
  const live = new Set(registry.list().map((t) => t.name));

  console.log("(a) toolkits name real tools");
  await test("every specialist tool is registered", () => {
    const missing = [];
    for (const [id, s] of Object.entries(manager.SPECIALISTS)) {
      for (const n of s.tools) if (!live.has(n)) missing.push(`${id}:${n}`);
    }
    assert.deepStrictEqual(missing, []);
  });
  await test("every ESSENTIAL tool is registered", () => {
    assert.deepStrictEqual(manager.ESSENTIAL.filter((n) => !live.has(n)), []);
  });
  await test("each specialist has a role, cues and a toolkit", () => {
    for (const [id, s] of Object.entries(manager.SPECIALISTS)) {
      assert.ok(s.role && s.role.length > 40, `${id} role`);
      assert.ok(s.cues instanceof RegExp, `${id} cues`);
      assert.ok(s.tools.length >= 5, `${id} tools`);
    }
  });

  console.log("(b) cue words");
  const cases = [
    ["call mom", "comms"],
    ["send a whatsapp to Ravi saying I'm late", "comms"],
    ["remind me to pay rent tomorrow at 9", "planner"],
    ["set an alarm for 6 am", "planner"],
    ["what's the weather in Bangalore", "info"],
    ["any news about ISRO", "info"],
    ["order biryani from swiggy", "commerce"],
    ["recharge my jio", "commerce"],
    ["draw a poster for my cafe", "creative"],
    ["play some old hindi songs", "creative"],
    ["turn on the flashlight", "device"],
    ["uninstall candy crush", "device"],
    ["remember that my wife's birthday is 4 june", "memory"],
    ["show my documents that expire this month", "records"],
    // found by live testing with the real model, 2026-10-31
    ["can you sort out dinner for the kids tonight", "commerce"],
    ["my mother keeps asking about her pension papers", "records"],
    ["I need to get to the airport by six", "commerce"],
    ["is it going to be cold enough for a jacket", "info"],
  ];
  for (const [text, want] of cases) {
    await test(`"${text}" -> ${want}`, () => {
      assert.ok(manager.byRules(text).includes(want), `got ${manager.byRules(text).join(",") || "none"}`);
    });
  }
  await test("two parts reach two specialists", () => {
    const got = manager.byRules("order biryani and tell Ravi I'm running late");
    assert.ok(got.includes("commerce") && got.includes("comms"), got.join(","));
  });
  await test("never more than three specialists", () => {
    const got = manager.byRules("call mom, remind me at 5, order pizza, draw a cat and turn on wifi");
    assert.ok(got.length <= 3, got.join(","));
  });
  await test("relationship words alone are not a memory request", () => {
    assert.ok(!manager.byRules("my mother keeps asking about her pension papers").includes("memory"));
  });
  await test("thanks and greetings never ask the model", async () => {
    for (const t of ["thanks so much for that", "good morning to you", "okay that is great"]) {
      assert.ok(manager.SMALL_TALK.test(t), t);
      assert.strictEqual((await manager.decide({ text: t })).via, "none", t);
    }
  });
  await test("a plain question is not an Information request (seen in the app)", () => {
    const got = manager.byRules("What is on my shopping list and what do you remember about me");
    assert.ok(!got.includes("info"), got.join(","));
    assert.ok(got.includes("commerce") && got.includes("memory"), got.join(","));
  });
  await test("small talk names no specialist", () => {
    assert.deepStrictEqual(manager.byRules("hello there"), []);
    assert.deepStrictEqual(manager.byRules("thanks a lot"), []);
  });

  console.log("(c) follow-ups carry the previous specialists");
  await test("a yes keeps them", async () => {
    const session = {};
    const first = await manager.decide({ text: "send 200 rupees to amma on upi", session });
    assert.strictEqual(first.via, "aira");
    const next = await manager.decide({ text: "yes do it", session });
    assert.strictEqual(next.via, "carry");
    assert.deepStrictEqual(next.agents, first.agents);
  });
  await test("not after the carry window", async () => {
    const session = { manager: { agents: ["commerce"], at: Date.now() - 11 * 60_000 } };
    const next = await manager.decide({ text: "yes", session });
    assert.notStrictEqual(next.via, "carry");
  });
  await test("a new subject is routed fresh, not carried", async () => {
    const session = { manager: { agents: ["commerce"], at: Date.now() } };
    const next = await manager.decide({ text: "what's the weather tomorrow in Pune", session });
    assert.strictEqual(next.via, "aira");
    assert.ok(next.agents.includes("info"));
  });

  console.log("(d) the tool list");
  const base = ["web_search", "get_weather", "create_reminder", "place_phone_call", "draft_text"];
  await test("no specialist: the old selection, untouched", () => {
    assert.strictEqual(manager.toolsFor({ agents: [] }, { base, live }), base);
  });
  await test("must, essential, toolkit, then base", () => {
    const out = manager.toolsFor({ agents: ["commerce"] }, { base, must: ["run_shortcut"], live, cap: 40 });
    assert.strictEqual(out[0], "run_shortcut");
    for (const n of manager.ESSENTIAL) assert.ok(out.includes(n), n);
    assert.ok(out.includes("order_food") && out.includes("pay_by_upi"));
    assert.ok(out.indexOf("order_food") < out.indexOf("place_phone_call"));
    assert.strictEqual(new Set(out).size, out.length, "no duplicates");
  });
  await test("capped, but never below must + essential", () => {
    const out = manager.toolsFor({ agents: ["planner", "commerce", "records"] }, { base, live, cap: 40 });
    assert.strictEqual(out.length, 40);
    const tiny = manager.toolsFor({ agents: ["planner"] }, { base, must: ["run_shortcut"], live, cap: 3 });
    assert.ok(tiny.length >= 1 + manager.ESSENTIAL.length);
  });
  await test("a big toolkit cannot crowd a second specialist out (found by e2e-g1)", () => {
    const text = "forget that I am vegetarian, and set an alarm for 6 am";
    const agents = manager.byRules(text);
    assert.ok(agents.includes("planner") && agents.includes("memory"), agents.join(","));
    const out = manager.toolsFor({ agents }, { base: ["forget_memory"], live, cap: 40 });
    assert.ok(out.length <= 40);
    for (const n of ["forget_memory", "set_alarm", "remember_fact"]) assert.ok(out.includes(n), n);
    // each specialist keeps a fair share even with no scorer hint
    const blind = manager.toolsFor({ agents: ["planner", "memory"] }, { base: [], live, cap: 40 });
    const memoryShare = manager.SPECIALISTS.memory.tools.filter((n) => blind.includes(n)).length;
    assert.ok(memoryShare >= 8, `memory kept ${memoryShare}`);
  });
  await test("tools this user lacks are dropped", () => {
    const out = manager.toolsFor({ agents: ["records"] }, { base: [], live: new Set(["web_search", "record_entry"]) });
    assert.deepStrictEqual(out.sort(), ["record_entry", "web_search"]);
  });
  await test("the brief: nothing for one kind of work; several parts are hers, no team", () => {
    assert.strictEqual(manager.briefFor({ agents: [] }), "");
    assert.strictEqual(manager.briefFor({ agents: ["comms"] }), "");
    const two = manager.briefFor({ agents: ["comms", "commerce"] });
    assert.ok(/COMMUNICATION/.test(two) && /SHOPPING AND MONEY/.test(two) && /several parts/.test(two));
    assert.ok(!/\[MANAGER\]|Specialists for/.test(two) && /Never mention agents/.test(two), two);
  });

  console.log("(e) skips");
  await test("a shortcut or garbled turn is not routed", async () => {
    assert.strictEqual((await manager.decide({ text: "call mom", skip: true })).via, "skip");
  });
  await test("the app's own note is not routed", async () => {
    assert.strictEqual((await manager.decide({ text: "[SYSTEM] call ended", owner: false })).via, "skip");
  });
  await test("empty text is not routed", async () => {
    assert.strictEqual((await manager.decide({ text: "   " })).via, "skip");
  });
  await test("AI_MANAGER=off is the old behaviour", async () => {
    process.env.AI_MANAGER = "off";
    const plan = await manager.decide({ text: "call mom" });
    delete process.env.AI_MANAGER;
    assert.strictEqual(plan.via, "skip");
    assert.strictEqual(manager.toolsFor(plan, { base, live }), base);
  });

  console.log("(f) the model step");
  await test("short chat never asks the model", async () => {
    const plan = await manager.decide({ text: "hi there" });
    assert.strictEqual(plan.via, "none");
  });
  await test("without a key an unreadable turn falls back to none, fast", async () => {
    const plan = await manager.decide({ text: "can you sort out the thing we talked about" });
    assert.strictEqual(plan.via, "none");
    assert.ok(plan.ms < 200, `${plan.ms}ms`);
  });

  console.log("(h) what the phone shows: no agents");
  await test("the phone is never told about agents", () => {
    const none = { via: "aira", agents: [], toolAgent: {} };
    assert.deepStrictEqual(manager.controlFor({ agents: ["commerce", "comms"], via: "aira" }, ["order_food"]), none);
    assert.deepStrictEqual(manager.controlFor(null), none);
  });

  console.log("(j) Aira first: the manager only when needed");
  await test("one specialist's words: Aira handles it, no team note", async () => {
    const p = await manager.decide({ text: "set an alarm for 6 am" });
    assert.deepStrictEqual([p.via, p.agents.join(",")], ["aira", "planner"]);
    assert.strictEqual(manager.briefFor(p), "");
    assert.ok(manager.toolsFor(p, { base: [], live }).includes("set_alarm"), "its tools are still offered");
  });
  await test("several kinds of work: still Aira, with every part's tools", async () => {
    const p = await manager.decide({ text: "order biryani and tell Ravi I'm running late" });
    assert.strictEqual(p.via, "aira");
    assert.ok(p.agents.length >= 2);
    const out = manager.toolsFor(p, { base: [], live, cap: 40 });
    assert.ok(out.includes("order_food") && out.includes("send_agent_message"));
  });
  await test("nothing matched: Aira answers, no model call by default", async () => {
    const p = await manager.decide({ text: "can you sort out the thing we talked about" });
    assert.deepStrictEqual([p.via, p.agents.length], ["none", 0]);
  });
  await test("an assistant nobody named is Aira", () => {
    const ctx = require("../src/users/context");
    assert.strictEqual(ctx.DEFAULT_ASSISTANT_NAME, "Aira");
    assert.strictEqual(ctx.nameOrDefault("assistant"), "Aira");
    assert.strictEqual(ctx.nameOrDefault("Zara"), "Zara");
    // The former default, saved by setup's first suggestion, is Aira too.
    assert.strictEqual(ctx.nameOrDefault(" Ma" + "ya "), "Aira");
  });
  await test("the agents get a map of the app", () => {
    const g = require("../src/agents/appGuide").appGuide("Aira");
    assert.ok(/Home, Hub/.test(g) && !/Design/.test(g));
    assert.ok(/only assistant/.test(g) && /Never mention agents/.test(g), "Aira never presents a team");
    assert.ok(!/Your agents|specialist agents —|The owner sees the team/.test(g));
    assert.ok(g.length < 1600);
  });

  console.log("(i) no Manager persona (removed 2026-11-22): only the main assistant");
  await test("'talk to your manager' is an ordinary turn, never a takeover", async () => {
    const session = {};
    const p = await manager.decide({ text: "I want to talk to your manager", session });
    assert.notStrictEqual(p.via, "manager");
    assert.strictEqual(p.addressed, undefined);
    assert.ok(!session.persona);
    assert.deepStrictEqual(manager.controlFor(p), { via: "aira", agents: [], toolAgent: {} });
  });
  await test("an old session still marked by the Manager goes back to the assistant", async () => {
    const session = { persona: { id: "manager", at: Date.now() } };
    await manager.decide({ text: "set an alarm for 6", session });
    assert.strictEqual(session.persona, null);
  });
  await test("the old persona switch is gone; the Manager is one answer, with no way to keep the conversation", () => {
    // hand_to_manager is back as an escalation (agents/escalation.js, owner
    // 2026-12-02): one better answer in another voice, then the assistant.
    assert.ok(!registry.get("hand_back_to_assistant"));
    assert.ok(!registry.get("talk_as_agent"));
  });

  console.log("(g) parallel-safe tools (registry.isParallelSafe)");
  registry.seal({ strict: false });
  await test("the read-only allowlist names real tools", () => {
    assert.deepStrictEqual([...registry.READ_ONLY_LEGACY].filter((n) => !live.has(n)), []);
  });
  await test("plain reads may run together", () => {
    for (const n of ["get_weather", "web_search", "list_reminders", "recall_memory"]) {
      assert.ok(registry.isParallelSafe(n), n);
    }
  });
  await test("writes, device actions and money never do", () => {
    for (const n of ["create_reminder", "cancel_scheduled_task", "add_finance_item", "remember_fact",
      "send_agent_message", "place_phone_call", "pay_by_upi", "order_food", "send_developer_feedback",
      "create_document", "start_task", "shopping_list_add", "set_alarm", "phone_control"]) {
      assert.ok(!registry.isParallelSafe(n), n);
    }
  });
  await test("someone else's words are read in order, never in parallel", () => {
    for (const n of registry.UNTRUSTED_SOURCES) assert.ok(!registry.isParallelSafe(n), n);
  });
  await test("an unknown tool is not safe", () => {
    assert.ok(!registry.isParallelSafe("no_such_tool"));
  });

  // THE MANAGER, AS AN ESCALATION (agents/escalation.js, owner 2026-12-02).
  const esc = require("../src/agents/escalation");
  await test("the Manager is offered to the live voice of a new enough build only", () => {
    assert.ok(esc.offered({ mode: "live", build: esc.MIN_BUILD }));
    assert.ok(!esc.offered({ mode: "live", build: esc.MIN_BUILD - 1 }), "an older build cannot say it in his voice");
    assert.ok(!esc.offered({ mode: "voice", build: esc.MIN_BUILD + 5 }), "not the classic voice");
    assert.ok(!esc.offered({ mode: "chat", build: esc.MIN_BUILD + 5 }), "not typed turns");
    process.env.MANAGER = "off";
    assert.ok(!esc.offered({ mode: "live", build: esc.MIN_BUILD }));
    delete process.env.MANAGER;
  });
  await test("hand_to_manager is a registered tool, near the front of the live list", () => {
    assert.ok(registry.get("hand_to_manager"));
    const names = require("../src/ai/liveTools").liveNames(registry.list(), { must: [] });
    assert.ok(names.includes("hand_to_manager"));
  });
  await test("the Manager's voice is the other gender to the assistant's, never the same voice", () => {
    const { byId } = require("../src/ai/liveVoices");
    assert.strictEqual(byId(esc.managerVoice({ voice: "marin" })).gender, "male");
    assert.strictEqual(byId(esc.managerVoice({ voice: "cedar" })).gender, "female");
    assert.strictEqual(byId(esc.managerVoice({ voice: "", gender: "female" })).gender, "male");
    assert.strictEqual(byId(esc.managerVoice({})).gender, "male", "an unknown assistant voice is treated as hers");
    assert.notStrictEqual(esc.managerVoice({ voice: "ash" }), "ash");
    assert.notStrictEqual(esc.managerVoice({ voice: "sage" }), "sage");
  });
  await test("his answer comes from the strong model, over a fresh search", async () => {
    const seen = {};
    const out = await esc.answer(
      { request: "Dr Ajit Shetty, orthopaedic surgeon in Leeds: his contact details", tried: "I could not find him", assistant: "Zara", owner: "Hari", language: "English" },
      {
        model: "strong-model",
        search: async (q) => { seen.q = q; return { ok: true, data: [{ title: "Answer", snippet: "He consults at Spire Methley Park Hospital, Methley Lane, Leeds LS26 9HG. ".repeat(8), url: "https://example.org/a" }] }; },
        deepRead: async () => { seen.deep = true; return []; },
        chat: async (o) => { seen.chat = o; return { text: "Manager here. He consults at **Spire Methley Park Hospital**, Leeds.  Zara is with you again." }; },
      });
    assert.ok(out.ok && out.searched);
    assert.ok(/Dr Ajit Shetty/.test(seen.q));
    assert.strictEqual(seen.chat.model, "strong-model");
    assert.ok(/Spire Methley Park/.test(seen.chat.messages[0].content), "the evidence reaches the model");
    assert.ok(/ALREADY ANSWERED: I could not find him/.test(seen.chat.messages[0].content));
    assert.ok(/Manager here/.test(seen.chat.system) && /Zara/.test(seen.chat.system) && /Never invent/.test(seen.chat.system));
    assert.ok(!seen.deep, "a full search answer needs no second read");
    assert.strictEqual(out.say, "Manager here. He consults at Spire Methley Park Hospital, Leeds. Zara is with you again.", "no markdown is read aloud");
  });
  await test("a thin search is read more deeply; a silent model leaves the search's own words", async () => {
    let deep = false;
    const out = await esc.answer({ request: "fare from Bengaluru to Mangaluru tomorrow" }, {
      model: "m",
      search: async () => ({ ok: true, speak: "Flights start at 7:15 AM.", data: [{ title: "Fares", snippet: "from 3,200", url: "https://example.org/f" }] }),
      deepRead: async () => { deep = true; return [{ site: "example.org", url: "https://example.org/f", lines: ["07:15 IndiGo 3,200"] }]; },
      chat: async () => { throw new Error("busy"); },
    });
    assert.ok(deep);
    assert.ok(out.ok && /^Manager here\. Flights start at 7:15 AM\./.test(out.say));
  });
  await test("nothing found and no model: the assistant is told to carry on herself", async () => {
    const out = await esc.answer({ request: "anything" }, { model: "m", search: async () => null, chat: async () => ({ text: "" }) });
    assert.ok(!out.ok);
    assert.ok(!(await esc.answer({ request: "  " }, {})).ok);
  });
  await test("a long answer stops at the end of a sentence", async () => {
    const out = await esc.answer({ request: "x" }, { model: "m", search: async () => null, chat: async () => ({ text: "Manager here. " + "This is one more sentence of it. ".repeat(60) }) });
    assert.ok(out.say.length <= 900 && out.say.endsWith("."));
  });
  await test("the live rule: your manager is the Manager, a named manager is a phone call", () => {
    const rule = esc.managerRule("Zara");
    assert.ok(/hand_to_manager/.test(rule) && /place_phone_call/.test(rule) && /third time/.test(rule) && /Zara/.test(rule));
    assert.ok(/ALREADY said this/.test(esc.afterNote("Zara")) && /Do not repeat/.test(esc.afterNote("Zara")));
  });

  console.log(`\n${passed} passed${process.exitCode ? " — FAILURES above" : ""}`);
  process.exit(process.exitCode || 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
