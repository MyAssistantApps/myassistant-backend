/**
 * THE SWEEPS PICK USERS IN SQL — `npm run test:scheduler-sql`.
 *
 * Morning briefs and date reminders select their users in SQL (local hour
 * window, "already sent today", "a date tomorrow") instead of loading every
 * user with a push token. SQL only narrows: this test builds users in every
 * time zone and checks that exactly the users the per-user rules choose are
 * notified, no more and no fewer.
 *
 * Needs a THROWAWAY database in DATABASE_URL; without one it says so and passes.
 */
const hasDb = Boolean(process.env.DATABASE_URL);
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgres://test:test@localhost:5432/test";
process.env.JWT_SECRET = process.env.JWT_SECRET || "scheduler-sql-test-secret-0123456789ab";
const assert = require("assert");

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); process.exitCode = 1; }
}

(async () => {
  console.log("\nscheduler: users selected in SQL");
  if (!hasDb) { console.log("  (no DATABASE_URL: skipped)"); return; }

  const db = require("../src/db");
  await db.init();
  const push = require("../src/services/push");
  const brief = require("../src/services/brief");
  const scheduler = require("../src/proactive/scheduler");
  const { offsetOr } = require("../src/services/tz");

  const tag = `sq${String(Date.now()).slice(-7)}`;
  const sent = [];
  push.sendNotification = async (token, title, body, data) => {
    if (String(token).startsWith(tag)) sent.push({ token, title, body, kind: data?.kind });
    return true;
  };
  brief.buildBrief = async () => ({ agenda: [], messages: [], promises: [] });

  // The per-user rule, as the loop applies it (tzOffsetOf + localHour).
  const tzOf = (u) => {
    const r = offsetOr(u.tz_offset_min, null);
    if (r !== null) return r;
    const n = Number(u.timezone);
    return Number.isFinite(n) && Math.abs(n) <= 840 && u.timezone !== "" ? n : 330;
  };
  const hourAt = (tz) => new Date(Date.now() + tz * 60_000).getUTCHours();
  const quiet = (tz) => { const h = hourAt(tz); return h >= 22 || h < 7; };
  const dayKey = (tz) => new Date(Date.now() + tz * 60_000).toISOString().slice(0, 10);

  // Every half hour from UTC-12 to UTC+14, with and without a chosen hour,
  // plus the odd rows: offset only in the text column, a bad offset, none.
  const users = [];
  let i = 0;
  for (let tz = -720; tz <= 840; tz += 30) {
    for (const briefHour of [null, hourAt(tz), (hourAt(tz) + 5) % 24]) {
      users.push({ tz_offset_min: tz, timezone: "", brief_hour: briefHour, brief_push: 1 });
    }
  }
  users.push({ tz_offset_min: null, timezone: "330", brief_hour: null, brief_push: 1 });
  users.push({ tz_offset_min: null, timezone: " -300 ", brief_hour: null, brief_push: 1 });
  users.push({ tz_offset_min: null, timezone: "Asia/Kolkata", brief_hour: null, brief_push: 1 });
  users.push({ tz_offset_min: 5000, timezone: "", brief_hour: null, brief_push: 1 });
  users.push({ tz_offset_min: null, timezone: "", brief_hour: null, brief_push: 1 });
  for (let tz = -720; tz <= 840; tz += 60) {
    users.push({ tz_offset_min: tz, timezone: "", brief_hour: hourAt(tz), brief_push: 0 });
  }

  for (const u of users) {
    u.token = `${tag}-${i++}`;
    u.id = Number((await db.one(
      `INSERT INTO users (email, name, fcm_token, created_at, tz_offset_min, timezone, brief_hour, brief_push)
       VALUES ($1,'Test User',$2,$3,$4,$5,$6,$7) RETURNING id`,
      [`${u.token}@example.test`, u.token, Date.now(), u.tz_offset_min, u.timezone, u.brief_hour, u.brief_push])).id);
  }
  // A third of the users in their window already had today's brief.
  const already = new Set();
  for (const u of users.filter((_, n) => n % 3 === 0)) {
    await db.run(`INSERT INTO kv (k, v) VALUES ($1,'1') ON CONFLICT DO NOTHING`,
      [`morning:${u.id}:${dayKey(tzOf(u))}`]);
    already.add(u.id);
  }

  await test("morning briefs reach exactly the users the per-user rule picks", async () => {
    const expected = users.filter((u) => {
      if (u.brief_push === 0 || already.has(u.id)) return false;
      const tz = tzOf(u);
      const want = u.brief_hour ?? 8;
      const h = hourAt(tz);
      return h >= want && h < want + 3 && !quiet(tz);
    }).map((u) => u.token).sort();
    sent.length = 0;
    await scheduler.sweepMorningBriefs();
    const got = sent.filter((s) => s.kind === "morning_brief").map((s) => s.token).sort();
    assert.ok(expected.length > 0, "the fixture should have someone due");
    assert.deepStrictEqual(got, expected);
  });

  await test("a second sweep the same day sends nothing", async () => {
    sent.length = 0;
    await scheduler.sweepMorningBriefs();
    assert.strictEqual(sent.filter((s) => s.kind === "morning_brief").length, 0);
  });

  await test("date reminders reach exactly the users with a date tomorrow, in daytime", async () => {
    const withDate = users.filter((_, n) => n % 2 === 0);
    for (const u of withDate) {
      const c = await db.one(
        `INSERT INTO clients (user_id, name, created_at, updated_at) VALUES ($1,'Chetan',$2,$2) RETURNING id`, [u.id, Date.now()]);
      const t = new Date(Date.now() + tzOf(u) * 60_000 + 86_400_000);
      await db.run(
        `INSERT INTO person_dates (user_id, person_id, label, month, day, created_at)
         VALUES ($1,$2,'birthday',$3,$4,$5)`,
        [u.id, c.id, t.getUTCMonth() + 1, t.getUTCDate(), Date.now()]);
    }
    const other = users[1];
    const c2 = await db.one(`INSERT INTO clients (user_id, name, created_at, updated_at) VALUES ($1,'Ravi',$2,$2) RETURNING id`, [other.id, Date.now()]);
    const notTomorrow = new Date(Date.now() + tzOf(other) * 60_000 + 5 * 86_400_000);
    await db.run(
      `INSERT INTO person_dates (user_id, person_id, label, month, day, created_at)
       VALUES ($1,$2,'anniversary',$3,$4,$5)`,
      [other.id, c2.id, notTomorrow.getUTCMonth() + 1, notTomorrow.getUTCDate(), Date.now()]);

    const expected = withDate.filter((u) => {
      const tz = tzOf(u);
      const h = hourAt(tz);
      return h >= 8 && h < 21 && !quiet(tz);
    }).map((u) => u.token).sort();
    sent.length = 0;
    await scheduler.sweepPersonDates();
    const got = sent.filter((s) => s.kind === "person_date").map((s) => s.token).sort();
    assert.deepStrictEqual(got, expected);
    sent.length = 0;
    await scheduler.sweepPersonDates();
    assert.strictEqual(sent.filter((s) => s.kind === "person_date").length, 0, "once per date");
  });

  await db.run(`DELETE FROM person_dates WHERE user_id = ANY($1::int[])`, [users.map((u) => u.id)]);
  await db.run(`DELETE FROM clients WHERE user_id = ANY($1::int[])`, [users.map((u) => u.id)]);
  await db.run(`DELETE FROM users WHERE id = ANY($1::int[])`, [users.map((u) => u.id)]);
  await db.close();
  console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
})().catch((e) => { console.error(e); process.exit(1); });
