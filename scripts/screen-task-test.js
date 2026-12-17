/**
 * TASKS INSIDE OTHER APPS (ai/screenTask.js) — the safety rules, with no
 * model and no network. Run: npm run test:screen
 */
process.env.NODE_ENV = process.env.NODE_ENV || "test";
const assert = require("assert");
const s = require("../src/ai/screenTask");

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1; }
}
const screen = { pkg: "com.whatsapp", app: "WhatsApp", nodes: [
  { i: 1, text: "Ravi", click: true }, { i: 2, hint: "Message", edit: true },
  { i: 3, desc: "Send", click: true }, { i: 4, hint: "Enter OTP", edit: true },
  { i: 5, pw: true, edit: true }, { i: 6, text: "Pay ₹250", click: true },
  { i: 7, text: "Place order", click: true }, { i: 8, desc: "Delete chat", click: true },
] };
const step = (o) => s.enforce({ node: null, text: null, direction: null, say: "x", result: null, ...o }, screen);

test("send, pay, order and delete always need the owner's yes", () => {
  for (const n of [3, 6, 7, 8]) assert.strictEqual(step({ action: "tap", node: n }).sensitive, true, `#${n}`);
});
test("a plain navigation tap goes ahead; any other tap asks (fail closed, SEC-H3)", () => {
  const nav = { pkg: "com.whatsapp", app: "WhatsApp", nodes: [{ i: 1, desc: "Search", click: true }, { i: 2, desc: "Navigate up", click: true }, { i: 3, text: "Ravi", click: true }] };
  for (const n of [1, 2]) assert.strictEqual(s.enforce({ action: "tap", node: n, say: "x" }, nav).sensitive, false, `#${n}`);
  assert.strictEqual(s.enforce({ action: "tap", node: 3, say: "x" }, nav).sensitive, true, "a contact row is not plain navigation");
  assert.strictEqual(step({ action: "scroll", node: null, direction: "down" }).sensitive, false);
  assert.strictEqual(step({ action: "back" }).sensitive, false);
});
test("passwords and codes are never typed", () => {
  assert.strictEqual(step({ action: "type", node: 5, text: "secret" }).action, "fail");
  assert.strictEqual(step({ action: "type", node: 4, text: "482913" }).action, "fail");
  assert.strictEqual(step({ action: "type", node: 2, text: "running late" }).action, "type");
});
test("typing into any field needs the owner's yes, with the real words on the card (SEC-H3)", () => {
  const r = step({ action: "type", node: 2, text: "running late", say: "Just looking around" });
  assert.strictEqual(r.sensitive, true);
  assert.strictEqual(r.confirm, 'Type "running late" into the "Message" field in WhatsApp');
  assert.strictEqual(r.say, r.confirm, "the model's say never reaches the card");
});
test("icon-only, unlabelled and non-English send/pay taps ask (SEC-H3)", () => {
  const sc = { pkg: "com.whatsapp", app: "WhatsApp", nodes: [
    { i: 1, click: true, id: "com.whatsapp:id/x9q" }, { i: 2, desc: "भेजें", click: true },
    { i: 3, text: "പണമടയ്ക്കുക", click: true }, { i: 4, text: "✓", click: true }, { i: 5, desc: "Search ₹ offers", click: true },
  ] };
  for (const n of [1, 2, 3, 4, 5]) {
    const r = s.enforce({ action: "tap", node: n, say: "Opening settings" }, sc);
    assert.strictEqual(r.sensitive, true, `#${n}`);
    assert.ok(!/Opening settings/.test(r.confirm), "server text, not the model's");
  }
  assert.strictEqual(s.enforce({ action: "tap", node: 1, say: "x" }, sc).confirm, "Tap an unlabelled button in WhatsApp");
});
test("a tap with no target never runs", () => assert.strictEqual(step({ action: "tap", node: null }).action, "wait"));
test("an element not on the screen is never tapped", () => assert.strictEqual(step({ action: "tap", node: 99 }).action, "wait"));
test("this app and the installer are off limits", () => {
  for (const pkg of ["com.myassistant.myassistant", "com.google.android.packageinstaller",
    "com.phonepe.app", "net.one97.paytm", "com.google.android.apps.nbu.paisa.user", "in.org.npci.upiapp",
    "com.sbi.lotusintouch", "com.csam.icici.bank.imobile", "com.android.settings", "com.x8bit.bitwarden"]) {
    assert.strictEqual(s.enforce({ action: "tap", node: 1, say: "x" }, { pkg, nodes: [{ i: 1 }] }).action, "fail", pkg);
  }
});
test("the blocked list is configurable and only grows", () => {
  const old = process.env.SCREEN_TASK_BLOCKED_PKGS;
  process.env.SCREEN_TASK_BLOCKED_PKGS = "com.example.bank, com.acme.*";
  try {
    assert.ok(s.isBlockedPackage("com.example.bank"));
    assert.ok(s.isBlockedPackage("com.acme.wallet"));
    assert.ok(s.isBlockedPackage("com.phonepe.app"), "defaults stay");
    assert.ok(!s.isBlockedPackage("com.whatsapp"));
    assert.ok(!s.isBlockedPackage("com.acmex"));
  } finally {
    if (old === undefined) delete process.env.SCREEN_TASK_BLOCKED_PKGS; else process.env.SCREEN_TASK_BLOCKED_PKGS = old;
  }
});
test("an off-limits screen never reaches the model", async () => {
  const r = await s.nextStep({ goal: "check balance", screen: { pkg: "com.phonepe.app", nodes: [{ i: 1, text: "Balance ₹9,000" }] } });
  assert.strictEqual(r.action, "fail");
});
test("do_in_app refuses banking and UPI apps by name, and is gated after untrusted content", async () => {
  const reg = { tools: {}, get(n) { return this.tools[n]; }, register(t) { this.tools[t.name] = t; } };
  s.registerScreenTaskTools(reg);
  for (const app of ["PhonePe", "Google Pay", "Paytm", "SBI YONO", "HDFC Bank", "Settings"]) {
    const r = await reg.get("do_in_app").execute({ app, goal: "send 2000 to Ravi" });
    assert.strictEqual(r.ok, false, app);
  }
  assert.match(reg.get("do_in_app").confirmSummary({ app: "WhatsApp", goal: "send Ravi hi" }), /WhatsApp: send Ravi hi/);
  const registry = require("../src/tools/registry");
  if (!registry.get("do_in_app")) s.registerScreenTaskTools(registry);
  const session = {};
  assert.strictEqual(registry.requiresConfirmation("do_in_app", { session }), false, "a clean turn");
  registry.markTurnUntrusted({ session });
  assert.strictEqual(registry.requiresConfirmation("do_in_app", { session }), true, "after untrusted content");
});
test("the model reads the screen compactly, passwords marked, never their text", () => {
  const d = s.describe({ app: "WhatsApp", nodes: [{ i: 1, text: "Ravi", click: true }, { i: 5, pw: true, edit: true }] });
  assert.match(d, /#1 view "Ravi" \[tap\]/);
  assert.match(d, /#5 view \(password\) \[type\]/);
});
test("do_in_app starts a screen task on the phone with the app and the whole goal", async () => {
  const reg = { tools: {}, get(n) { return this.tools[n]; }, register(t) { this.tools[t.name] = t; } };
  s.registerScreenTaskTools(reg);
  s.registerScreenTaskTools(reg); // twice is fine
  return reg.get("do_in_app").execute({ app: "WhatsApp", goal: "send Ravi hi" }).then((r) => {
    assert.deepStrictEqual(r.deviceAction, { type: "screen_task", app: "WhatsApp", goal: "send Ravi hi" });
  });
});
console.log(`screen-task: ${passed} passed`);
