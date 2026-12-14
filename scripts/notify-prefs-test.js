/**
 * NOTIFICATION SETTINGS TESTS — `npm run test:notify-prefs`.
 *
 * users/notifyPrefs.js against a THROWAWAY database: optional topics are
 * switched per user, the morning brief shares the voice switch, and the
 * push sender skips only what the user turned off.
 */
const assert = require("assert");
if (!process.env.DATABASE_URL) {
  console.log("notify-prefs: set DATABASE_URL to a THROWAWAY database to run these tests");
  process.exit(0);
}
const db = require("../src/db");
const prefs = require("../src/users/notifyPrefs");

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); process.exitCode = 1; }
}

(async () => {
  await db.init();
  const tag = Date.now().toString(36);
  const mk = async (n) => Number((await db.one(
    "INSERT INTO users (email, name, fcm_token, created_at) VALUES ($1,$2,$3,$4) RETURNING id",
    [`np-${n}-${tag}@test.local`, n, `tok-${n}-${tag}`, Date.now()])).id);
  const asha = await mk("asha");
  const ravi = await mk("ravi");

  console.log("\nnotification settings");

  await test("everything is on for a new account, and the always-delivered kinds are named", async () => {
    const p = await prefs.get(asha);
    assert.deepStrictEqual(p.topics.map((t) => t.id), ["brief", "meetings", "weekly", "nudges", "dates", "offers"]);
    assert.ok(p.topics.every((t) => t.on && t.title && t.detail));
    assert.match(p.always, /Reminders, messages, calls/);
  });

  await test("a topic turned off is off for that user only, and can be turned on again", async () => {
    await prefs.set(asha, "offers", false);
    await prefs.set(asha, "nudges", false);
    let p = await prefs.get(asha);
    assert.deepStrictEqual(p.topics.filter((t) => !t.on).map((t) => t.id), ["nudges", "offers"]);
    assert.ok((await prefs.get(ravi)).topics.every((t) => t.on));
    p = await prefs.set(asha, "nudges", true);
    assert.deepStrictEqual(p.topics.filter((t) => !t.on).map((t) => t.id), ["offers"]);
  });

  await test("the morning brief is the same switch as the voice command's", async () => {
    await prefs.set(asha, "brief", false);
    assert.strictEqual(Number((await db.one("SELECT brief_push FROM users WHERE id = $1", [asha])).brief_push), 0);
    await db.run("UPDATE users SET brief_push = 1 WHERE id = $1", [asha]);
    assert.ok((await prefs.get(asha)).topics.find((t) => t.id === "brief").on);
  });

  await test("an unknown setting is refused", async () => {
    await assert.rejects(prefs.set(asha, "reminders", false), (e) => e.status === 400);
  });

  await test("the sender skips only an optional kind the holder of the token turned off", async () => {
    const tok = `tok-asha-${tag}`;
    assert.strictEqual(await prefs.blocked(tok, { type: "cashback" }), true);
    assert.strictEqual(await prefs.blocked(tok, { kind: "momentum" }), false, "nudges were turned on again");
    assert.strictEqual(await prefs.blocked(tok, { kind: "agent_message" }), false, "messages always go");
    assert.strictEqual(await prefs.blocked(tok, { kind: "reminder" }), false);
    assert.strictEqual(await prefs.blocked(tok, null), false);
    assert.strictEqual(await prefs.blocked(`tok-ravi-${tag}`, { type: "cashback" }), false);
    assert.strictEqual(await prefs.blocked("no-such-token", { type: "cashback" }), false);
  });

  await test("push.send refuses a switched-off kind before reaching Firebase", async () => {
    const push = require("../src/services/push");
    const r = await push.send(`tok-asha-${tag}`, "Cashback", "You earned", { type: "cashback" });
    // Without Firebase configured the sender stops earlier; with it, here.
    assert.strictEqual(r.ok, false);
    assert.ok(r.skipped);
  });

  console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
  setTimeout(() => process.exit(process.exitCode || 0), 50).unref();
})();
