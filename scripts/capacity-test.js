/**
 * THE CAPACITY GATE — `npm run test:capacity`.
 * Part 1 (always): the day boundary and the switch.
 * Part 2 (with DATABASE_URL, a THROWAWAY database): who gets in, who waits.
 */
const hasDb = Boolean(process.env.DATABASE_URL);
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgres://test:test@localhost:5432/test";
process.env.JWT_SECRET = process.env.JWT_SECRET || "capacity-test-secret-capacity-0001";
delete process.env.SIGNUP_CAP_DAILY;
const assert = require("assert");
const C = require("../src/users/capacity");

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); process.exitCode = 1; }
}

(async () => {
  console.log("\ncapacity: rules");
  await test("the day starts at midnight in India", () => {
    const t = Date.parse("2026-12-12T20:00:00Z"); // 01:30 on the 13th in India
    assert.strictEqual(new Date(C.istDayStart(t)).toISOString(), "2026-12-12T18:30:00.000Z");
  });
  await test("no cap set means no gate", async () => {
    assert.strictEqual(C.dailyCap(), 0);
    await C.admit({ email: "a@b.co" }); // no database needed: returns at once
    process.env.SIGNUP_CAP_DAILY = "abc"; assert.strictEqual(C.dailyCap(), 0);
    process.env.SIGNUP_CAP_DAILY = "-3"; assert.strictEqual(C.dailyCap(), 0);
    process.env.SIGNUP_CAP_DAILY = "2.7"; assert.strictEqual(C.dailyCap(), 2);
    delete process.env.SIGNUP_CAP_DAILY;
  });

  if (!hasDb) { console.log(`\ncapacity: ${passed} passed (database part skipped)`); return; }

  const db = require("../src/db");
  await db.init();
  await C.migrate();
  await db.query("DELETE FROM waitlist");
  const mk = (email) => db.createUser({ email, name: "T", passwordHash: "x", provider: "email" });
  const app = require("express")();
  app.use(require("express").json());
  app.use("/auth", require("../src/routes/auth"));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const signup = (email) => fetch(`${base}/auth/signup`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "longenough1", name: "New Person" }),
  });
  const stamp = Date.now();
  const em = (s) => `cap-${stamp}-${s}@example.com`;

  console.log("\ncapacity: sign-ups");
  try {
    const today = (await db.query("SELECT COUNT(*)::int AS n FROM users WHERE created_at >= $1", [C.istDayStart()]))[0].n;
    process.env.SIGNUP_CAP_DAILY = String(today + 1);

    await test("under the cap a new person signs up", async () => {
      const r = await signup(em("first"));
      assert.strictEqual(r.status, 200);
    });

    await test("over the cap the next one waits, told in words, and is on the list once", async () => {
      const r = await signup(em("second"));
      assert.strictEqual(r.status, 503);
      const j = await r.json();
      assert.strictEqual(j.code, "capacity_full");
      assert.match(j.error, /waitlist/);
      assert.strictEqual((await signup(em("second"))).status, 503);
      const row = (await db.query("SELECT tries, name FROM waitlist WHERE email=$1", [em("second")]))[0];
      assert.strictEqual(row.tries, 2);
      assert.strictEqual(row.name, "New Person");
      assert.strictEqual(await db.findByEmail(em("second")), null);
    });

    await test("an existing account still signs in when full", async () => {
      const r = await fetch(`${base}/auth/login`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: em("first"), password: "longenough1" }),
      });
      assert.strictEqual(r.status, 200);
    });

    await test("a returning Google user is never gated; a new one is", async () => {
      const g = await db.upsertSocialUser({ provider: "google", sub: `g-${stamp}`, email: em("first"), emailVerified: true, admit: C.admit });
      assert.strictEqual(g.created, false);
      await assert.rejects(
        db.upsertSocialUser({ provider: "google", sub: `g2-${stamp}`, email: em("g2"), emailVerified: true, name: "G Two", admit: C.admit }),
        (e) => e instanceof C.CapacityFull);
      assert.ok((await db.query("SELECT 1 FROM waitlist WHERE email=$1", [em("g2")]))[0]);
    });

    await test("the oldest are invited first, and an invited person gets in while full", async () => {
      const before = await C.list();
      assert.ok(before.waiting >= 2);
      const invited = await C.invite({ count: 1 });
      assert.deepStrictEqual(invited, [em("second")]);
      assert.strictEqual((await signup(em("second"))).status, 200);
      const row = (await db.query("SELECT joined_at FROM waitlist WHERE email=$1", [em("second")]))[0];
      assert.ok(row.joined_at);
      assert.deepStrictEqual(await C.invite({ emails: [em("G2").toUpperCase()] }), [em("g2")]);
    });

    await test("deleting the account removes its waitlist entry", async () => {
      const u = await db.findByEmail(em("second"));
      await require("../src/routes/privacy").deleteUserEverywhere(u.id);
      assert.strictEqual((await db.query("SELECT 1 FROM waitlist WHERE email=$1", [em("second")])).length, 0);
    });

    await test("with the cap removed everyone signs up", async () => {
      delete process.env.SIGNUP_CAP_DAILY;
      assert.strictEqual((await signup(em("third"))).status, 200);
      await mk(em("fourth"));
    });
  } finally {
    delete process.env.SIGNUP_CAP_DAILY;
    server.close();
  }
  console.log(`\ncapacity: ${passed} passed`);
  await db.close?.();
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
