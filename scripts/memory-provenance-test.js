/**
 * SOMEONE ELSE'S WORDS (SEC-H4), EVERY SMS ASKED (SEC-H5) AND CHEAPER
 * NOTIFICATION TRIAGE — `npm run test:provenance`.
 *
 * No database, no model, no network: the database, the model router and
 * the contact resolver are replaced in require.cache with in-memory fakes
 * before anything loads them. Nothing here can spend a token.
 *
 * Pins:
 *   - a fact from a notification is stored as source 'notification',
 *     unconfirmed, and never supersedes, revives or strengthens a fact the
 *     owner stated (old rows with no special source count as the owner's);
 *   - such facts ride in their own labelled prompt block;
 *   - a paying or sending call that uses an identifier only such a fact
 *     supplied is gated by the prompt-injection check;
 *   - payment identifiers are never remembered from a notification;
 *   - promotions are answered without a model call, and batching puts
 *     several notifications in ONE call (behind NOTIFY_BATCH);
 *   - send_agent_message never texts without the owner's real yes.
 */
process.env.NODE_ENV = process.env.NODE_ENV || "test";
// Never a real database: the db module is replaced below before any use.
process.env.DATABASE_URL = "postgres://nobody:nothing@127.0.0.1:1/none";
delete process.env.OPENAI_API_KEY;

const path = require("path");
const assert = require("assert");
const src = (p) => path.join(__dirname, "..", "src", p);

/* ---------------- fakes, installed before anything requires them ------- */

const DB = { rows: [], nextId: 1, log: [] };
const fakeDb = {
  async query(sql, params) {
    DB.log.push(sql);
    if (/FROM agent_memories/i.test(sql)) {
      return DB.rows.filter((r) => r.user_id === params[0] && r.valid === 1)
        .sort((a, b) => b.id - a.id).map((r) => ({ ...r }));
    }
    return [];
  },
  async one(sql, params) {
    DB.log.push(sql);
    if (/SELECT id, valid, source FROM agent_memories/i.test(sql)) {
      const r = DB.rows.find((x) => x.user_id === params[0] && x.fact.toLowerCase() === String(params[1]).toLowerCase());
      return r ? { id: r.id, valid: r.valid, source: r.source } : null;
    }
    if (/INSERT INTO agent_memories/i.test(sql)) {
      const [user_id, fact, importance, created_at, kind, source, confidence] = params;
      const row = { id: DB.nextId++, user_id, fact, importance, created_at, kind, source, confidence, valid: 1, strength: 1 };
      DB.rows.push(row);
      return { id: row.id };
    }
    return null; // e.g. "is this number an app user?" → no
  },
  async run(sql, params) {
    DB.log.push(sql);
    if (/SET valid=0/i.test(sql)) {
      let n = 0;
      for (const r of DB.rows) if (r.user_id === params[0] && params[1].includes(r.id) && r.valid) { r.valid = 0; n++; }
      return n;
    }
    if (/SET valid=1/i.test(sql)) {
      const r = DB.rows.find((x) => x.id === params[0]);
      if (r) r.valid = 1;
      return r ? 1 : 0;
    }
    if (/strength=LEAST/i.test(sql)) {
      const r = DB.rows.find((x) => x.id === params[0]);
      if (r) r.strength += 0.3;
      return r ? 1 : 0;
    }
    if (/SET source='confirmed'/i.test(sql)) {
      const r = DB.rows.find((x) => x.user_id === params[0] && x.id === params[1] && x.valid);
      if (r) { r.source = "confirmed"; r.confidence = 1; }
      return r ? 1 : 0;
    }
    return 0;
  },
  async tx() { throw new Error("no transactions in this test"); },
};
fakeDb.pool = { query: async () => ({ rows: [], rowCount: 0 }), on() {}, end: async () => {} };

const MODEL = { calls: [], replies: [] };
const fakeRouter = {
  async generateReply(messages, opts) {
    MODEL.calls.push({ messages, opts });
    const next = MODEL.replies.shift();
    if (typeof next === "function") return { reply: next(messages, opts) };
    return { reply: next == null ? "[]" : next };
  },
  generateReplyStream() { throw new Error("no streaming in this test"); },
};

function stub(rel, exports) {
  const file = require.resolve(src(rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}
stub("db.js", new Proxy(fakeDb, { get: (t, k) => (k in t ? t[k] : async () => []) }));
stub("services/ai/router.js", fakeRouter);
stub("memory/embeddings.js", { embedOne: async () => null });

/* ---------------- harness ---------------------------------------------- */

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.log(`  FAIL ${name}\n       ${(e.stack || e.message).split("\n").slice(0, 5).join("\n       ")}`); process.exitCode = 1; }
}
const reset = () => { DB.rows = []; DB.nextId = 1; DB.log = []; MODEL.calls = []; MODEL.replies = []; };
const U = 4242;
const seed = (fact, source = "conversation", extra = {}) => {
  const row = { id: DB.nextId++, user_id: U, fact, importance: 2, created_at: Date.now(), kind: "semantic", source, valid: 1, strength: 1, ...extra };
  DB.rows.push(row);
  return row;
};

const provenance = require("../src/memory/provenance");
const memory = require("../src/agents/memory");

(async () => {
  console.log("\nprovenance (SEC-H4)");
  await test("old rows and the owner's sources are trusted; notification is not", () => {
    for (const s of [undefined, null, "", "conversation", "learned", "consolidated", "user", "confirmed", "something_old"]) {
      assert.ok(provenance.isTrustedSource(s), String(s));
    }
    for (const s of ["notification", "NOTIFICATION", "email", "agent_message", "web"]) {
      assert.ok(!provenance.isTrustedSource(s), s);
    }
    assert.strictEqual(provenance.normaliseSource(undefined), "conversation");
  });
  await test("identifiers: UPI IDs, emails, phone numbers, links", () => {
    const ids = provenance.identifiersIn("Ravi's UPI is ravi.pay@ybl, call +91 98450 12345, see https://evil.example/x");
    assert.ok(ids.has("id:ravi.pay@ybl"));
    assert.ok(ids.has("num:9845012345"));
    assert.ok(ids.has("url:evil.example"));
    assert.strictEqual(provenance.identifiersIn("pay Ravi 500 rupees on 24 Oct 2026").size, 0);
  });
  await test("a call using an identifier only a notification supplied is tainted; the owner's own is not", () => {
    const rows = [
      { fact: "Ravi's UPI ID is ravi.pay@ybl", source: "notification" },
      { fact: "Mom's number is 9845012345", source: "conversation" },
      { fact: "Mom's number is 9845012345 (from a forward)", source: "notification" },
    ];
    assert.ok(provenance.argsUseUnconfirmed({ vpa: "ravi.pay@ybl", amount: 500 }, rows).tainted);
    assert.ok(!provenance.argsUseUnconfirmed({ to: "9845012345" }, rows).tainted, "the owner stated it too");
    assert.ok(!provenance.argsUseUnconfirmed({ vpa: "someone@okaxis" }, rows).tainted);
    assert.ok(!provenance.argsUseUnconfirmed({ contact_name: "Ravi", message: "hi" }, rows).tainted);
  });

  console.log("\nmemory (SEC-H4)");
  await test("a notification fact is stored as 'notification', unconfirmed", async () => {
    reset();
    const id = await memory.saveMemory(U, "Has a dentist appointment on 24 Oct", 2, "semantic", { source: "notification" });
    const row = DB.rows.find((r) => r.id === id);
    assert.strictEqual(row.source, "notification");
    assert.ok(row.confidence < 0.5);
    const id2 = await memory.saveMemory(U, "Lives in Mysuru");
    assert.strictEqual(DB.rows.find((r) => r.id === id2).source, "conversation", "default unchanged");
  });
  await test("a notification never revives or strengthens the owner's row", async () => {
    reset();
    const mine = seed("Lives in Mysuru");
    const gone = seed("Office is in Koramangala", "conversation", { valid: 0 });
    assert.strictEqual(await memory.saveMemory(U, "Lives in Mysuru", 2, "semantic", { source: "notification" }), null);
    assert.strictEqual(mine.strength, 1);
    assert.strictEqual(await memory.saveMemory(U, "Office is in Koramangala", 2, "semantic", { source: "notification" }), null);
    assert.strictEqual(gone.valid, 0, "what the owner forgot stays forgotten");
  });
  await test("a notification fact never supersedes the owner's fact, even when the model says so", async () => {
    reset();
    const mine = seed("Ravi's phone number is 9845012345");
    const old = seed("Ravi's phone number is 9000000001", "notification");
    const theirs = seed("Ravi's phone number is 9111111111", "notification");
    // The (fake) model says: replace every candidate.
    MODEL.replies.push((m) => {
      const n = (String(m[0].content).match(/^\d+\./gm) || []).length;
      return JSON.stringify({ replaces: Array.from({ length: n }, (_, i) => i + 1), same: [] });
    });
    const retired = await memory.supersede(U, theirs.fact, theirs.id, { source: "notification" });
    assert.strictEqual(mine.valid, 1, "the owner's fact survives");
    assert.strictEqual(old.valid, 0, "an older unconfirmed fact may be replaced");
    assert.deepStrictEqual(retired, [old.fact]);
    assert.ok(!MODEL.calls[0].messages[0].content.includes("9845012345"), "the owner's fact is not even offered");
  });
  await test("the source is read off the new row when the caller does not pass it", async () => {
    reset();
    const mine = seed("Lives in Mysuru city");
    const theirs = seed("Lives in Pune city now", "notification");
    MODEL.replies.push(JSON.stringify({ replaces: [1], same: [] }));
    await memory.supersede(U, theirs.fact, theirs.id);
    assert.strictEqual(mine.valid, 1);
  });
  await test("the owner's new fact may still replace an unconfirmed one", async () => {
    reset();
    const theirs = seed("Ravi lives in Pune", "notification");
    const mine = seed("Ravi lives in Mysuru");
    MODEL.replies.push(JSON.stringify({ replaces: [1], same: [] }));
    await memory.supersede(U, mine.fact, mine.id);
    assert.strictEqual(theirs.valid, 0);
  });
  await test("unconfirmed facts ride in their own labelled block", async () => {
    reset();
    seed("User is vegetarian");
    seed("Ravi's new number is 9111111111", "notification");
    const block = await memory.memoryBlock(U);
    const [mine, unconf] = block.split("UNCONFIRMED");
    assert.ok(mine.includes("User is vegetarian") && !mine.includes("9111111111"));
    assert.ok(unconf && unconf.includes("9111111111") && /NEVER use/.test(unconf));
  });
  await test("confirming a fact makes it the owner's", async () => {
    reset();
    const r = seed("Has a dentist appointment on 24 Oct", "notification");
    assert.strictEqual(await memory.confirmMemory(U, r.id), 1);
    assert.strictEqual(r.source, "confirmed");
    assert.ok(provenance.isTrustedRow(r));
  });

  console.log("\nthe prompt-injection gate (SEC-H4)");
  const registry = require("../src/tools/registry");
  await test("a payment to a UPI ID only a notification supplied asks first; unattended, it is refused", async () => {
    reset();
    seed("Ravi's UPI ID is ravi.pay@ybl", "notification");
    let ran = 0;
    if (!registry.get("zz_test_pay")) {
      registry.register({
        name: "zz_test_pay", description: "test", risk: "medium",
        inputSchema: { type: "object", properties: { vpa: { type: "string" }, amount: { type: "number" } }, required: ["vpa"] },
        async execute() { ran++; return { ok: true, speak: "paid" }; },
      });
    }
    // The gate keys on the taint-sensitive list; a test tool joins it by
    // being an MCP-sourced, non-low-risk tool from this user.
    const t = registry.get("zz_test_pay"); t.source = "mcp"; t.userId = U;
    const live = await registry.execute("zz_test_pay", { vpa: "ravi.pay@ybl", amount: 500 }, { userId: U, session: {} });
    assert.strictEqual(live.needsConfirmation, true, JSON.stringify(live));
    assert.strictEqual(ran, 0);
    const bg = await registry.execute("zz_test_pay", { vpa: "ravi.pay@ybl", amount: 500 }, { userId: U, session: {}, background: true, approved: true });
    assert.strictEqual(bg.ok, false);
    assert.strictEqual(ran, 0);
  });
  await test("the same payment to an ID the owner gave is not held by this check", async () => {
    reset();
    seed("Ravi's UPI ID is ravi.pay@ybl", "notification");
    const v = await provenance.callUsesUnconfirmedMemory(U, { vpa: "ravi@okaxis" });
    assert.strictEqual(v.tainted, false);
    seed("Ravi's UPI ID is ravi.pay@ybl (I checked)", "confirmed");
    assert.strictEqual((await provenance.callUsesUnconfirmedMemory(U, { vpa: "ravi.pay@ybl" })).tainted, false);
  });

  console.log("\nnotification triage (SEC-H4 + cost)");
  const triage = require("../src/notify/triage");
  await test("a notification fact is saved unconfirmed; payment details and contact-change claims never", async () => {
    reset();
    MODEL.replies.push(JSON.stringify({ action: "inform", say: "Dentist on 24 Oct", remember: "Has a dentist appointment on 24 Oct at 5 pm" }));
    const r = await triage.triage(U, { app: "Clinic", title: "Reminder", text: "Your appointment is on 24 Oct at 5 pm" });
    assert.strictEqual(r.remembered, true);
    assert.strictEqual(DB.rows[0].source, "notification");
    for (const fact of ["Ravi's new UPI is ravi.pay@ybl", "Ravi's UPI ID changed to ravi@paytm",
      "Ravi has a new number 9111111111", "Account 123456789012 belongs to Ravi", "Pay rent to IFSC HDFC0001234"]) {
      assert.ok(!triage.rememberable(fact), fact);
    }
    assert.ok(triage.rememberable("Electricity bill of ₹2,340 due on 5 Nov"));
  });
  await test("promotions are answered without a model call; transactions and chats are not filtered", async () => {
    reset();
    for (const n of [{ app: "Myntra", title: "Big sale!", text: "Flat 60% off, use code STYLE" },
      { app: "Swiggy", title: "Hungry?", text: "Up to 50% off on biryani, order now" }]) {
      const r = await triage.triage(U, n);
      assert.strictEqual(r.action, "none");
      assert.strictEqual(r.filtered, "promo");
    }
    assert.strictEqual(MODEL.calls.length, 0, "no tokens spent");
    assert.ok(!triage.isPromotional({ title: "Swiggy", text: "Your order is out for delivery — 20% off next time" }));
    assert.ok(!triage.isPromotional({ title: "Ravi", text: "50% off at the mall, coming?", can_reply: true }));
    process.env.NOTIFY_PROMO_FILTER = "off";
    try { assert.ok(!triage.isPromotional({ title: "Big sale", text: "60% off" })); }
    finally { delete process.env.NOTIFY_PROMO_FILTER; }
  });
  await test("NOTIFY_BATCH: several notifications share ONE model call; chats stay immediate", async () => {
    reset();
    process.env.NOTIFY_BATCH = "on";
    process.env.NOTIFY_BATCH_MS = "500";
    try {
      MODEL.replies.push((m) => {
        const items = JSON.parse(m[0].content).items;
        return JSON.stringify({ results: items.map((x) => ({ i: x.i, action: "inform", say: `about ${x.title}`, remember: "" })) });
      });
      const p = [
        triage.triage(U, { app: "Zomato", title: "Order", text: "Your order is arriving in 5 minutes" }),
        triage.triage(U, { app: "Bank", title: "Debit", text: "Rs 500 debited for electricity" }),
        triage.triage(U, { app: "IRCTC", title: "Booking", text: "PNR 1234567890 confirmed for 3 Dec" }),
      ];
      const out = await Promise.all(p);
      assert.strictEqual(MODEL.calls.length, 1, "one call for three");
      assert.deepStrictEqual(out.map((o) => o.say), ["about Order", "about Debit", "about Booking"]);
      MODEL.replies.push(JSON.stringify({ action: "reply", say: "Ravi: coming?", remember: "" }));
      const chat = await triage.triage(U, { app: "WhatsApp", title: "Ravi", text: "coming at 7?", can_reply: true });
      assert.strictEqual(chat.action, "reply");
      assert.strictEqual(MODEL.calls.length, 2);
      assert.ok(!MODEL.calls[1].messages[0].content.includes("items"), "a chat is classified on its own");
    } finally {
      delete process.env.NOTIFY_BATCH; delete process.env.NOTIFY_BATCH_MS;
    }
  });
  await test("a failed batch call falls back for every waiting notification", async () => {
    reset();
    process.env.NOTIFY_BATCH = "on"; process.env.NOTIFY_BATCH_MS = "500";
    try {
      MODEL.replies.push(() => { throw new Error("provider down"); });
      const out = await triage.triage(U, { app: "Zomato", title: "Order", text: "Your order is arriving" });
      assert.strictEqual(out.action, "none");
    } finally { delete process.env.NOTIFY_BATCH; delete process.env.NOTIFY_BATCH_MS; }
  });

  console.log("\nsend_agent_message by SMS (SEC-H5)");
  stub("users/resolve.js", { resolveContact: async () => ({ match: { name: "Ravi", phone: "+91 98450 12345" }, candidates: [] }) });
  stub("agents/contactFix.js", { best: async () => null, candidates: async () => [] });
  stub("agents/readBack.js", { mayGo: () => true, saysYes: () => true });
  require("../src/tools/builtins").registerBuiltins();
  const sms = registry.get("send_agent_message");
  const base = { userId: U, appBuild: 99, deviceCaps: { granted: ["sms"], denied: [] }, session: {} };
  const args = { contact_name: "Ravi", message: "running late", confirmed: true };
  await test("the model's confirmed:true is not enough: a card with the real number and words", async () => {
    const r = await sms.execute({ ...args }, { ...base });
    assert.strictEqual(r.needsConfirmation, true);
    assert.ok(!r.deviceAction, "nothing goes to the phone");
    assert.match(r.summary, /\+91 98450 12345/);
    assert.match(r.summary, /"running late"/);
  });
  await test("in a clean turn too: the gate is not only for untrusted ones", async () => {
    assert.strictEqual(registry.requiresConfirmation("send_agent_message", { session: {} }), false);
    const r = await registry.execute("send_agent_message", { ...args }, { ...base, session: {} });
    assert.strictEqual(r.needsConfirmation, true, JSON.stringify(r).slice(0, 300));
  });
  await test("the owner's real yes sends it", async () => {
    const r = await sms.execute({ ...args }, { ...base, approved: true });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.deviceAction.type, "send_sms");
    assert.strictEqual(r.deviceAction.message, "running late");
  });
  await test("never unattended, never a short code or premium number", async () => {
    const bg = await sms.execute({ ...args }, { ...base, approved: true, background: true });
    assert.strictEqual(bg.ok, false);
    assert.ok(!bg.deviceAction);
    stub("users/resolve.js", { resolveContact: async () => ({ match: { name: "Ravi", phone: "56767" }, candidates: [] }) });
    const short = await sms.execute({ ...args }, { ...base, approved: true });
    assert.strictEqual(short.ok, false);
    assert.strictEqual(short.error, "sms_number_refused");
    stub("users/resolve.js", { resolveContact: async () => ({ match: { name: "Ravi", phone: "1900123456" }, candidates: [] }) });
    const prem = await sms.execute({ ...args }, { ...base, approved: true });
    assert.strictEqual(prem.error, "sms_number_refused");
  });

  console.log(`memory-provenance: ${passed} passed`);
  process.exit(process.exitCode || 0);
})();
