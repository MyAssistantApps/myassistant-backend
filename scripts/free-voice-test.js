/**
 * THE PHONE'S OWN VOICE — `npm run test:free-voice` (owner, 2026-12-05).
 *
 * People without an active plan (or out of credits) are told to speak
 * replies with the phone's own text-to-speech (/ai/config
 * models.ttsEngine = "device"); paying people keep the cloud voice.
 * FREE_VOICE / the "free_voice" setting: unpaid (default) | exhausted | off.
 */
const assert = require("assert");

if (!process.env.DATABASE_URL) {
  console.log("free-voice: DATABASE_URL not set — skipped");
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

(async () => {
  const db = require("../src/db");
  if (db.init) await db.init();
  const billingStore = require("../src/billing/store");
  if (billingStore.migrate) await billingStore.migrate();
  const billing = require("../src/billing/service");
  const config = require("../src/ai/config");

  const tag = Date.now();
  const mk = async (n) => Number((await db.one(
    "INSERT INTO users (email, name, created_at) VALUES ($1,$2,$3) RETURNING id",
    [`fv-${tag}-${n}@example.test`, `FV ${n}`, Date.now()])).id);
  const free = await mk("free");
  const paid = await mk("paid");
  await billing.grant(paid, { plan: "pro", days: 30, note: "test" });
  const setMode = async (m, setting) => {
    await db.run("DELETE FROM billing_settings WHERE key = 'free_voice'").catch(() => {});
    if (m === undefined) delete process.env.FREE_VOICE; else process.env.FREE_VOICE = m;
    if (setting) await billingStore.setSetting("free_voice", setting);
    await billingStore.settings(true);
  };
  const engine = async (uid) => (await config.forUser(uid)).models.ttsEngine;

  await test("default: no plan → the phone's voice; a paid plan → the cloud voice", async () => {
    await setMode(undefined);
    assert.strictEqual(await billing.freeVoiceMode(), "unpaid");
    assert.strictEqual(await engine(free), "device");
    assert.strictEqual(await engine(paid), "server");
  });
  await test("a paid plan out of credits → the phone's voice", async () => {
    await db.run("UPDATE wallets SET free_used = 100000, monthly_left = 0, pack_left = 0 WHERE user_id = $1", [paid]);
    assert.strictEqual(await engine(paid), "device");
    await db.run("UPDATE wallets SET free_used = 0, monthly_left = 5000 WHERE user_id = $1", [paid]);
    assert.strictEqual(await engine(paid), "server");
  });
  await test("exhausted: a free user with credits left keeps the cloud voice", async () => {
    await setMode("exhausted");
    assert.strictEqual(await engine(free), "server");
    await db.run("UPDATE wallets SET free_used = 100000 WHERE user_id = $1", [free]);
    assert.strictEqual(await engine(free), "device");
    await db.run("UPDATE wallets SET free_used = 0 WHERE user_id = $1", [free]);
  });
  await test("off: everyone keeps the cloud voice; the admin setting beats the env", async () => {
    await setMode("off");
    assert.strictEqual(await engine(free), "server");
    await setMode("off", "unpaid");
    assert.strictEqual(await engine(free), "device");
  });
  await test("a broken wallet lookup never takes the voice away", async () => {
    assert.strictEqual(await billing.usesDeviceVoice(0), false);
  });

  await setMode(undefined);
  console.log(`\nfree-voice: ${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
  await (db.close ? db.close() : Promise.resolve());
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
}).finally(() => setTimeout(() => process.exit(process.exitCode || 0), 100).unref());
