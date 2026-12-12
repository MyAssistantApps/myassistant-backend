/**
 * REMINDER CALLS ON THEIR OWN TIMER — `npm run test:urgent-lane`.
 * Needs DATABASE_URL (a THROWAWAY database). A reminder call that falls due
 * while a slow job runs is placed at once by the urgent lane, not after it.
 */
if (!process.env.DATABASE_URL) { console.log("urgent-lane: skipped (no DATABASE_URL)"); process.exit(0); }
process.env.JWT_SECRET = process.env.JWT_SECRET || "urgent-lane-test-secret-0000000001";
process.env.JOB_URGENT_POLL_MS = "50";
process.env.JOB_POLL_MS = "50";
const assert = require("assert");
const db = require("../src/db");
const jobs = require("../src/infra/jobs");

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); process.exitCode = 1; }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const status = async (id) => (await db.query("SELECT status FROM jobs WHERE id=$1", [id]))[0].status;

(async () => {
  await db.init();
  await db.query("DELETE FROM jobs");
  console.log("\nurgent lane");

  const placed = [];
  let release;
  const slowDone = new Promise((r) => { release = r; });
  jobs.HANDLERS.set("ul_slow", async () => { await slowDone; });
  const before = jobs.HANDLERS.get("reminder_call");
  jobs.HANDLERS.set("reminder_call", async (p) => { placed.push(p.n); });

  await test("only reminder calls and call retries are urgent", () => {
    assert.deepStrictEqual(jobs.URGENT_KINDS, ["reminder_call", "agent_call_retry"]);
  });

  await test("the urgent-only claim never takes other work", async () => {
    const id = await jobs.enqueue("ul_slow", {});
    assert.strictEqual(await jobs.runOne({ urgentOnly: true }), false);
    assert.strictEqual(await status(id), "pending");
    await db.query("DELETE FROM jobs");
  });

  await test("a call due during a slow job is placed without waiting for it", async () => {
    const slow = await jobs.enqueue("ul_slow", {});
    jobs.start();
    try {
      for (let i = 0; i < 60 && (await status(slow)) !== "running"; i++) await wait(50);
      assert.strictEqual(await status(slow), "running", "the slow job is under way");
      const call = await jobs.enqueue("reminder_call", { n: 1 });
      for (let i = 0; i < 60 && !placed.length; i++) await wait(50);
      assert.deepStrictEqual(placed, [1]);
      assert.strictEqual(await status(call), "done");
      assert.strictEqual(await status(slow), "running", "and the slow job is still running");
    } finally {
      release();
      for (let i = 0; i < 60 && (await status(slow)) === "running"; i++) await wait(50);
      jobs.stop();
    }
    assert.strictEqual(await status(slow), "done");
  });

  await test("the main worker still runs urgent jobs when the lane is off", async () => {
    await db.query("DELETE FROM jobs");
    const id = await jobs.enqueue("reminder_call", { n: 2 });
    assert.strictEqual(await jobs.drain(5), 1);
    assert.strictEqual(await status(id), "done");
    assert.deepStrictEqual(placed, [1, 2]);
  });

  if (before) jobs.HANDLERS.set("reminder_call", before); else jobs.HANDLERS.delete("reminder_call");
  jobs.HANDLERS.delete("ul_slow");
  await db.query("DELETE FROM jobs");
  console.log(`\nurgent-lane: ${passed} passed`);
  await db.close?.();
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
