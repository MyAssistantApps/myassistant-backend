/**
 * PLAN ENDING, RUNNING LOW, WIN-BACK — `npm run test:notices`.
 * Part 1 (always): which notice a person gets, from the facts alone.
 * Part 2 (with DATABASE_URL, a THROWAWAY database): who is told, once.
 */
const hasDb = Boolean(process.env.DATABASE_URL);
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgres://test:test@localhost:5432/test";
process.env.JWT_SECRET = process.env.JWT_SECRET || "notices-test-secret-notices-test-0001";
const assert = require("assert");
const N = require("../src/billing/notices");

const DAY = 86_400_000;
// Monday 14 December 2026, 12:00 in India.
const NOON_IST = Date.parse("2026-12-14T06:30:00Z");

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); process.exitCode = 1; }
}

(async () => {
  console.log("\nnotices: which one");
  const w = (o) => ({ user_id: 9, plan: "free", period_end: 0, monthly_left: 0, pack_left: 0, ...o });

  await test("a paid plan ending within 3 days is announced; its key is per period", () => {
    const n = N.pickWallet({ w: w({ plan: "pro", period_end: NOON_IST + 2 * DAY - 1000 }), now: NOON_IST, enforced: false, paidBefore: true, lowAt: 60 });
    assert.strictEqual(n.title, "Your Pro plan ends in 2 days");
    assert.strictEqual(n.data.screen, "plans");
    assert.match(n.key, /^notice:plan-end:9:\d+$/);
    const t = N.pickWallet({ w: w({ plan: "professional", period_end: NOON_IST + 3 * 3600_000 }), now: NOON_IST, enforced: false, paidBefore: false, lowAt: 60 });
    assert.strictEqual(t.title, "Your Professional plan ends tomorrow");
  });

  await test("no notice for a plan far from its end, a lapsed plan, or the free plan", () => {
    assert.strictEqual(N.pickWallet({ w: w({ plan: "pro", period_end: NOON_IST + 10 * DAY, monthly_left: 900 }), now: NOON_IST, enforced: true, paidBefore: true, lowAt: 60 }), null);
    assert.strictEqual(N.pickWallet({ w: w({ plan: "pro", period_end: NOON_IST - 1, monthly_left: 900 }), now: NOON_IST, enforced: true, paidBefore: true, lowAt: 60 }), null);
    assert.strictEqual(N.pickWallet({ w: w({}), now: NOON_IST, enforced: false, paidBefore: false, lowAt: 60 }), null);
  });

  await test("running low: only when enforced, only for someone who paid before", () => {
    const low = w({ pack_left: 20 });
    assert.strictEqual(N.pickWallet({ w: low, now: NOON_IST, enforced: false, paidBefore: true, lowAt: 60 }), null, "not enforced");
    assert.strictEqual(N.pickWallet({ w: low, now: NOON_IST, enforced: true, paidBefore: false, lowAt: 60 }), null, "never paid");
    const n = N.pickWallet({ w: low, now: NOON_IST, enforced: true, paidBefore: true, lowAt: 60 });
    assert.match(n.body, /^20 credits left/);
    assert.strictEqual(n.key, `notice:low:9:${N.isoWeek(NOON_IST)}`);
    const zero = N.pickWallet({ w: w({}), now: NOON_IST, enforced: true, paidBefore: true, lowAt: 60 });
    assert.match(zero.body, /used up/);
  });

  await test("win-back at 3 days and 7 days quiet, once each, never after a long absence", () => {
    const base = { userId: 4, createdAt: NOON_IST - 60 * DAY, now: NOON_IST };
    assert.strictEqual(N.pickWinback({ ...base, lastSeen: NOON_IST - 2 * DAY }), null);
    const three = N.pickWinback({ ...base, lastSeen: NOON_IST - 3.5 * DAY });
    assert.strictEqual(three.title, "Need a hand today?");
    const seven = N.pickWinback({ ...base, lastSeen: NOON_IST - 7.2 * DAY });
    assert.notStrictEqual(seven.key, three.key);
    assert.strictEqual(N.pickWinback({ ...base, lastSeen: NOON_IST - 5 * DAY }), null);
    assert.strictEqual(N.pickWinback({ ...base, lastSeen: NOON_IST - 40 * DAY }), null);
    assert.strictEqual(N.pickWinback({ ...base, lastSeen: 0 }), null, "never seen");
    assert.strictEqual(N.pickWinback({ ...base, createdAt: NOON_IST - DAY, lastSeen: NOON_IST - 3.5 * DAY }), null, "too new");
  });

  await test("the words never count days back at the person", () => {
    for (const ago of [3.5, 7.5]) {
      const n = N.pickWinback({ userId: 1, lastSeen: NOON_IST - ago * DAY, createdAt: 0, now: NOON_IST });
      assert.doesNotMatch(`${n.title} ${n.body}`, /\d|miss|been a while|forgot/i);
    }
  });

  await test("daytime only: 10:00 to 20:00 local", () => {
    assert.strictEqual(N.daytime(NOON_IST, 330), true);
    assert.strictEqual(N.daytime(NOON_IST, 0), false, "06:30 in London");
    assert.strictEqual(N.daytime(NOON_IST + 9 * 3600_000, 330), false, "21:00 in India");
  });

  if (!hasDb) { console.log(`\n${passed} passed (database part skipped)`); return; }

  console.log("\nnotices: who is told");
  const db = require("../src/db");
  await db.init();
  await require("../src/billing/store").migrate();
  const tag = `nt${String(Date.now()).slice(-7)}`;
  const mk = async (name, { lastSeen = NOON_IST, createdAt = NOON_IST - 90 * DAY } = {}) => Number((await db.one(
    `INSERT INTO users (email, name, fcm_token, created_at, last_seen_at, tz_offset_min)
     VALUES ($1,$2,$3,$4,$5,330) RETURNING id`,
    [`${tag}-${name}@example.test`, name, `${tag}-${name}`, createdAt, lastSeen])).id);
  const wallet = (uid, o) => db.run(
    `INSERT INTO wallets (user_id, plan, period_end, monthly_left, pack_left, updated_at) VALUES ($1,$2,$3,$4,$5,$6)`,
    [uid, o.plan || "free", o.period_end || 0, o.monthly_left || 0, o.pack_left || 0, NOON_IST]);
  const paid = (uid) => db.run(
    `INSERT INTO wallet_orders (user_id, sku, amount_paise, status, created_at, paid_at) VALUES ($1,'pack_1000',9900,'paid',$2,$2)`,
    [uid, NOON_IST - 20 * DAY]);

  const ending = await mk("ending");
  await wallet(ending, { plan: "pro", period_end: NOON_IST + 2 * DAY, monthly_left: 3000 });
  const lowPayer = await mk("lowpayer");
  await wallet(lowPayer, { pack_left: 10 }); await paid(lowPayer);
  const lowFree = await mk("lowfree");
  await wallet(lowFree, { pack_left: 0 });
  const quiet3 = await mk("quiet3", { lastSeen: NOON_IST - 3.4 * DAY });
  const quiet7 = await mk("quiet7", { lastSeen: NOON_IST - 7.4 * DAY });
  const gone = await mk("gone", { lastSeen: NOON_IST - 30 * DAY });
  const active = await mk("active");

  const sent = [];
  const send = async (token, title, body, data) => { if (token.startsWith(tag)) sent.push({ who: token.slice(tag.length + 1), title, kind: data.kind }); return true; };
  const run = (env) => N.sweep({ now: NOON_IST, send, env: { QUIET_HOURS_START: "22", QUIET_HOURS_END: "7", ...env } });

  await test("with the wallet off, only win-back is sent", async () => {
    sent.length = 0;
    const before = process.env.CREDITS; process.env.CREDITS = "off";
    try { await run({}); } finally { if (before === undefined) delete process.env.CREDITS; else process.env.CREDITS = before; }
    assert.deepStrictEqual(sent.map((s) => s.who).sort(), ["quiet3", "quiet7"]);
  });

  await test("enforced: the plan ending and the low payer; the free user is not asked to buy", async () => {
    sent.length = 0;
    const before = process.env.CREDITS; process.env.CREDITS = "enforce";
    try { await run({}); } finally { if (before === undefined) delete process.env.CREDITS; else process.env.CREDITS = before; }
    assert.deepStrictEqual(sent.map((s) => s.who).sort(), ["ending", "lowpayer"], "win-back already sent once");
    assert.ok(sent.every((s) => s.kind === "wallet"));
  });

  await test("a second sweep sends nothing; the switches turn each kind off", async () => {
    sent.length = 0;
    process.env.CREDITS = "enforce";
    await run({});
    assert.strictEqual(sent.length, 0);
    await db.run(`DELETE FROM kv WHERE k LIKE 'notice:%' AND (k LIKE $1 OR k LIKE $2 OR k LIKE $3)`,
      [`notice:%:${ending}:%`, `notice:%:${quiet3}:%`, `notice:%:${lowPayer}:%`]);
    await run({ WALLET_NOTICES: "off", WINBACK: "off" });
    assert.strictEqual(sent.length, 0);
    delete process.env.CREDITS;
    assert.ok(gone && active && lowFree);
  });

  const ids = [ending, lowPayer, lowFree, quiet3, quiet7, gone, active];
  await db.run("DELETE FROM wallet_orders WHERE user_id = ANY($1::int[])", [ids]);
  await db.run("DELETE FROM wallets WHERE user_id = ANY($1::int[])", [ids]);
  await db.run("DELETE FROM users WHERE id = ANY($1::int[])", [ids]);
  await db.close();
  console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
})().catch((e) => { console.error(e); process.exit(1); });
