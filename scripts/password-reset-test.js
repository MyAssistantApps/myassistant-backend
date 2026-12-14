/**
 * FORGOT-PASSWORD TESTS — `npm run test:password-reset`.
 *
 * An email account resets its password with a code sent to the phone
 * number it verified (routes/auth.js /forgot and /reset, through
 * services/callCode.js). Against a throwaway database, with the call
 * replaced by a fake that records the code it would have read out.
 */
const assert = require("assert");
if (!process.env.DATABASE_URL) {
  console.log("password-reset: set DATABASE_URL to a THROWAWAY database to run these tests");
  process.exit(0);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret-for-password-reset-0123456789ab";
process.env.BOLNA_API_KEY = "bn-test";
process.env.BOLNA_FROM_NUMBER = "+910000000000";
process.env.BOLNA_AGENT_ID = "agent-test";

const bcrypt = require("bcryptjs");
const express = require("express");
const db = require("../src/db");
const cc = require("../src/services/callCode");
const { verifySession } = require("../src/middleware/auth");

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); process.exitCode = 1; }
}

const calls = [];
cc._setDial(async (c) => { calls.push(c); return `exec-${calls.length}`; });
const lastCode = () => calls[calls.length - 1].code;

(async () => {
  await db.init();
  await cc.migrate();
  const app = express();
  app.use(express.json());
  app.use("/auth", require("../src/routes/auth"));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (p, body) => {
    const r = await fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };

  const tag = Date.now().toString(36);
  const email = `reset-${tag}@test.local`;
  const phone = `+9198450${String(Date.now()).slice(-5)}`;
  const u = await db.one(
    "INSERT INTO users (email, name, password_hash, phone_number, created_at) VALUES ($1,'Asha',$2,$3,$4) RETURNING id",
    [email, await bcrypt.hash("old-password-1", 4), phone, Date.now()]);
  const uid = Number(u.id);
  const noPhone = `nophone-${tag}@test.local`;
  await db.one("INSERT INTO users (email, name, password_hash, created_at) VALUES ($1,'Ravi',$2,$3) RETURNING id",
    [noPhone, await bcrypt.hash("old-password-2", 4), Date.now()]);
  const oldToken = require("jsonwebtoken").sign({ uid, iat: Math.floor(Date.now() / 1000) - 5 }, process.env.JWT_SECRET, { expiresIn: "1d" });

  console.log("\nforgot password");

  await test("the answer is the same for an account, an account without a phone, and no account", async () => {
    const a = await post("/auth/forgot", { email });
    const b = await post("/auth/forgot", { email: noPhone });
    const c = await post("/auth/forgot", { email: `nobody-${tag}@test.local` });
    assert.strictEqual(a.status, 200);
    assert.deepStrictEqual(a.body, b.body);
    assert.deepStrictEqual(a.body, c.body);
    assert.strictEqual(calls.length, 1, "only the account with a verified phone is called");
    assert.strictEqual(calls[0].to, phone);
    assert.ok(!JSON.stringify(a.body).includes(phone.slice(-4)), "the number is not revealed");
  });

  await test("a bad email address and a short password are refused in words", async () => {
    assert.strictEqual((await post("/auth/forgot", { email: "not-an-email" })).status, 400);
    const r = await post("/auth/reset", { email, code: lastCode(), password: "short" });
    assert.strictEqual(r.status, 400);
    assert.match(r.body.error, /at least 8 characters/);
  });

  await test("a wrong code changes nothing", async () => {
    const r = await post("/auth/reset", { email, code: "000000" === lastCode() ? "111111" : "000000", password: "new-password-1" });
    assert.strictEqual(r.status, 400);
    assert.match(r.body.error, /not correct or has expired/);
    const row = await db.one("SELECT password_hash FROM users WHERE id = $1", [uid]);
    assert.ok(await bcrypt.compare("old-password-1", row.password_hash));
  });

  await test("the right code sets the new password, signs in, and signs out every other device", async () => {
    const r = await post("/auth/reset", { email, code: lastCode(), password: "new-password-1" });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.token);
    assert.strictEqual(Number(r.body.user.id), uid);
    const row = await db.one("SELECT password_hash FROM users WHERE id = $1", [uid]);
    assert.ok(await bcrypt.compare("new-password-1", row.password_hash));
    const login = await post("/auth/login", { email, password: "new-password-1" });
    assert.strictEqual(login.status, 200);
    assert.strictEqual((await post("/auth/login", { email, password: "old-password-1" })).status, 401);
    assert.ok(!(await verifySession(r.body.token)).error, "the new token works");
    assert.ok((await verifySession(oldToken)).error, "an older session no longer works");
  });

  await test("a code works once", async () => {
    const r = await post("/auth/reset", { email, code: lastCode(), password: "another-password" });
    assert.strictEqual(r.status, 400);
  });

  await test("an account without a verified phone cannot be reset by guessing", async () => {
    const r = await post("/auth/reset", { email: noPhone, code: "123456", password: "new-password-2" });
    assert.strictEqual(r.status, 400);
    assert.match(r.body.error, /not correct or has expired/);
  });

  server.close();
  console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
  setTimeout(() => process.exit(process.exitCode || 0), 50).unref();
})();
