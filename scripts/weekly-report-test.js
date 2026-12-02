/**
 * THE WEEKLY REPORT FOR A PRACTICE — `npm run test:weekly`.
 * Part 1 (always): the week, the hour, the words.
 * Part 2 (with DATABASE_URL, a THROWAWAY database): who is told, once.
 */
const hasDb = Boolean(process.env.DATABASE_URL);
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgres://test:test@localhost:5432/test";
process.env.JWT_SECRET = process.env.JWT_SECRET || "weekly-test-secret-weekly-test-secret-01";
const assert = require("assert");
const weekly = require("../src/proactive/weeklyReport");

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); process.exitCode = 1; }
}

(async () => {
  console.log("\nweekly report");
  // Monday 7 December 2026, 10:00 in India.
  const monday10 = Date.parse("2026-12-07T04:30:00Z");

  await test("last week is Monday to Sunday in India; sent on Monday morning only", () => {
    const w = weekly.lastWeek(monday10);
    assert.strictEqual(new Date(w.start).toISOString(), "2026-11-29T18:30:00.000Z");
    assert.strictEqual(new Date(w.end).toISOString(), "2026-12-06T18:30:00.000Z");
    assert.strictEqual(w.key, "2026-12-07");
    assert.strictEqual(weekly.isSendTime(monday10), true);
    assert.strictEqual(weekly.isSendTime(monday10 - 2 * 3600_000), false, "8:00 is too early");
    assert.strictEqual(weekly.isSendTime(monday10 + 3 * 3600_000), false, "13:00 is too late");
    assert.strictEqual(weekly.isSendTime(monday10 + 86_400_000), false, "not on Tuesday");
  });

  await test("the words say only what was counted", () => {
    assert.strictEqual(weekly.words({}), null);
    assert.strictEqual(weekly.words({ appointments: 1 }), "Last week: 1 appointment.");
    assert.strictEqual(weekly.words({ appointments: 18, apptCalls: 12 }),
      "Last week: 18 appointments. Your assistant made 12 reminder calls for you.");
    assert.strictEqual(weekly.words({ hearings: 3, hearingCalls: 1 }),
      "Last week: 3 hearings. Your assistant made 1 reminder call for you.");
    assert.doesNotMatch(weekly.words({ appointments: 5, apptCalls: 5 }), /saved|avoided|no-show/i);
  });

  if (!hasDb) { console.log(`\n${passed} passed (database part skipped)`); return; }

  const db = require("../src/db");
  await db.init();
  await require("../src/clinic/store").migrate();
  await require("../src/pro/store").migrate();
  const tag = String(Date.now()).slice(-7);
  const mk = async (name, token) => Number((await db.one(
    "INSERT INTO users (email, name, fcm_token, created_at) VALUES ($1,$2,COALESCE($3,''),$4) RETURNING id",
    [`wk-${tag}-${name}@example.test`, name, token, Date.now()])).id);
  const appt = (uid, at, { reminded = 0, status = "booked" } = {}) => db.run(
    `INSERT INTO clinic_appointments (user_id, patient_name, starts_at, status, reminded_at, created_at, updated_at)
     VALUES ($1,'P',$2,$3,$4,$5,$5)`, [uid, at, status, reminded, Date.now()]);

  await test("a doctor with appointments last week is told once; others are not", async () => {
    const w = weekly.lastWeek(monday10);
    const doc = await mk("doc", "tok-doc");
    const quiet = await mk("quiet", "tok-quiet");
    const noPhone = await mk("nophone", null);
    await appt(doc, w.start + 86_400_000, { reminded: 1 });
    await appt(doc, w.start + 2 * 86_400_000);
    await appt(doc, w.start + 3 * 86_400_000, { status: "cancelled" });
    await appt(doc, w.end + 3600_000); // this week: not counted
    await appt(noPhone, w.start + 86_400_000);
    const sentTo = [];
    const send = async (token, title, body) => { sentTo.push([token, title, body]); return true; };
    assert.strictEqual(await weekly.sweep({ now: monday10 - 3 * 3600_000, send }), 0, "not before 9");
    assert.strictEqual(await weekly.sweep({ now: monday10, send }), 1);
    assert.deepStrictEqual(sentTo, [["tok-doc", "Your Week",
      "Last week: 2 appointments. Your assistant made 1 reminder call for you."]]);
    assert.strictEqual(await weekly.sweep({ now: monday10 + 600_000, send }), 0, "once a week");
    assert.ok(quiet);
  });

  await db.close();
  console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
})().catch((e) => { console.error(e); process.exit(1); });
