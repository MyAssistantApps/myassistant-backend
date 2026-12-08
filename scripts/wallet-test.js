/**
 * WALLET TESTS — `npm run test:wallet`.
 *
 * Part 1 (always): what a turn costs, the default tables, the mode.
 * Part 2 (with DATABASE_URL, a THROWAWAY database): the three pots and the
 * order they are spent in, a plan's month, a recharge from start to the
 * signed "paid" (once, for the right amount), enforcement, the admin's
 * switch and tables, and what the phone sees.
 */
const hasDb = Boolean(process.env.DATABASE_URL);
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgres://test:test@localhost:5432/test";
process.env.JWT_SECRET = process.env.JWT_SECRET || "wallet-test-secret-wallet-test-secret-0001";

const assert = require("assert");
const service = require("../src/billing/service");
const store = require("../src/billing/store");

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); process.exitCode = 1; }
}
const ENV = ["CREDITS", "RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET"];
function env(set) { for (const k of ENV) delete process.env[k]; Object.assign(process.env, set); }

(async () => {
  console.log("\nwallet — the decisions");

  await test("a turn's cost comes from the words said: live, standard voice, typed", async () => {
    const words = "x".repeat(900); // one minute of speech
    const live = await service.turnCost({ engine: "live", mode: "live", user: words, reply: words });
    assert.deepStrictEqual([live.kind, live.minutes, live.credits], ["live", 2, 640]);
    const std = await service.turnCost({ engine: "cloud", mode: "voice", user: words, reply: "" });
    assert.deepStrictEqual([std.kind, std.credits], ["standard", 65]);
    const typed = await service.turnCost({ engine: "cloud", mode: "chat", user: "hi", reply: "hello" });
    assert.deepStrictEqual([typed.kind, typed.credits], ["typed", 20]);
    assert.strictEqual(service.minutesOf("ok"), 0.25, "a spoken turn is a quarter-minute at least");
    assert.strictEqual(service.minutesOf("", ""), 0);
  });

  await test("the approved plan table: free, Plus, Pro, Professional, and three packs", () => {
    const p = Object.fromEntries(service.DEFAULTS.plans.map((x) => [x.id, x]));
    // Owner, 2026-12-08: prices unchanged; free 30 a day; Plus 2,000 + 20 a
    // day; Pro 5,500 + 30 a day; Professional 17,000 + 50 a day.
    assert.deepStrictEqual([p.plus.pricePaise, p.plus.credits, p.plus.freeDaily], [19900, 2000, 20]);
    assert.deepStrictEqual([p.pro.pricePaise, p.pro.credits, p.pro.freeDaily], [49900, 5500, 30]);
    assert.deepStrictEqual([p.professional.pricePaise, p.professional.credits, p.professional.freeDaily], [149900, 17000, 50]);
    assert.deepStrictEqual([p.free.freeDaily, p.free.liveVoice], [30, false]);
    assert.ok(30 * 30 * 2.85 < 2700, "a free account costs under Rs 27 a month");
    assert.deepStrictEqual(service.DEFAULTS.packs.map((x) => [x.credits, x.pricePaise]),
      [[1000, 9900], [5000, 44900], [10000, 79900]]);
    // Every plan and pack keeps a margin at 2.85 paise of cost a credit, after GST and a 15% store fee.
    // A plan's daily credits count too (30 days of them).
    for (const x of [...service.DEFAULTS.plans.filter((y) => y.pricePaise), ...service.DEFAULTS.packs]) {
      const net = (x.pricePaise / 1.18) * 0.85;
      assert.ok((x.credits + 30 * (x.freeDaily || 0)) * 2.85 < net * 0.6, `${x.id} keeps at least 40% margin`);
    }
  });

  if (!hasDb) {
    console.log(`\n${passed} passed (database part skipped: set DATABASE_URL to a throwaway database)`);
    return;
  }

  console.log("\nwallet — with a database");
  const db = require("../src/db");
  await db.init();
  await store.migrate();
  await db.run("DELETE FROM billing_settings");
  // The pots' own tests use round numbers: 100 free a day, no welcome gift.
  // (The free plan's real 50 and the gifts are tested at the end.)
  const plain = async () => {
    await store.setSetting("plans", service.DEFAULTS.plans.map((x) => ({ ...x, freeDaily: 100 })));
    await store.setSetting("growth", { welcome: 0, streakStep: 0 });
  };
  await plain();
  const tag = String(Date.now()).slice(-7);
  let seq = 0;
  const mk = async (name) => Number((await db.one(
    `INSERT INTO users (email, name, phone_number, phone_verified_at, created_at) VALUES ($1,$2,$3,$4,$4) RETURNING id`,
    [`w-${tag}-${name}@example.test`, name, `+9197${tag}${String(10 + seq++)}`, Date.now()])).id);

  await test("off by default: nothing is counted and the phone is shown nothing", async () => {
    env({});
    const u = await mk("off");
    assert.strictEqual(await service.mode(), "off");
    assert.strictEqual(await service.chargeTurn(u, { engine: "cloud", mode: "chat", user: "a", reply: "b" }), null);
    assert.deepStrictEqual(await service.summary(u), { enabled: false });
    assert.deepStrictEqual(await service.allowed(u, "live"), { ok: true });
  });

  env({ CREDITS: "observe" });
  const asha = await mk("asha");

  await test("credits are spent free first, then the month's, then bought ones", async () => {
    await store.setPlan(asha, "plus", 1500, { what: "test" });
    await store.addPack(asha, 1000, { what: "test pack" });
    let b = await service.balance(asha);
    assert.deepStrictEqual([b.free, b.monthly, b.pack, b.total], [100, 1500, 1000, 2600]);
    const a = await service.charge(asha, 60, "one");
    assert.deepStrictEqual([a.free, a.monthly, a.pack], [60, 0, 0]);
    const c = await service.charge(asha, 100, "two");
    assert.deepStrictEqual([c.free, c.monthly, c.pack], [40, 60, 0]);
    const d = await service.charge(asha, 1500, "three");
    assert.deepStrictEqual([d.free, d.monthly, d.pack, d.short], [0, 1440, 60, 0]);
    b = await service.balance(asha);
    assert.deepStrictEqual([b.free, b.monthly, b.pack], [0, 0, 940]);
  });

  await test("two spends at the same moment cannot take the same credit", async () => {
    const u = await mk("race");
    await store.addPack(u, 100, { what: "t" });
    await db.run("UPDATE wallets SET free_used = 100, free_day = $2 WHERE user_id = $1", [u, store.indiaDay()]);
    const out = await Promise.all(Array.from({ length: 8 }, () => store.spend(u, 30, { freeDaily: 100 })));
    assert.strictEqual(out.reduce((n, x) => n + x.taken, 0), 100, "exactly what was there");
    assert.strictEqual((await service.balance(u)).pack, 0);
  });

  await test("the free allowance returns the next India day; a plan's credits lapse when its month ends", async () => {
    const u = await mk("days");
    await store.setPlan(u, "plus", 1500, { what: "t" });
    await service.charge(u, 100, "today");
    assert.strictEqual((await service.balance(u)).free, 0);
    await db.run("UPDATE wallets SET free_day = '2020-01-01' WHERE user_id = $1", [u]);
    assert.strictEqual((await service.balance(u)).free, 100);
    await db.run("UPDATE wallets SET period_end = $2 WHERE user_id = $1", [u, Date.now() - 1000]);
    const b = await service.balance(u);
    assert.deepStrictEqual([b.plan.id, b.monthly], ["free", 0], "the month is over");
  });

  await test("a finished turn, a picture, a search and a call are each charged", async () => {
    const u = await mk("meter");
    await store.addPack(u, 5000, { what: "t" });
    await db.run("UPDATE wallets SET free_used = 100, free_day = $2 WHERE user_id = $1", [u, store.indiaDay()]);
    await service.chargeTurn(u, { engine: "live", mode: "live", user: "x".repeat(450), reply: "y".repeat(450) });
    await service.chargeAction(u, "image", 1);
    await service.chargeAction(u, "web_search", 2);
    await service.chargeAction(u, "call_minute", 1.5);
    const rows = await store.ledger(u, 10);
    const spent = rows.filter((r) => r.kind === "spend").map((r) => [-Number(r.credits), r.what]);
    assert.deepStrictEqual(spent.reverse(), [[320, "Live voice, 1 min"], [500, "Picture"], [100, "Web search, 2 min"], [375, "AI phone call, 1.5 min"]]);
  });

  // ---------------- a recharge ----------------
  let links = 0;
  const fakeGateway = (calls) => async (url, init) => {
    const body = JSON.parse(init.body);
    const n = ++links;
    calls.push({ url, body, auth: init.headers.authorization, id: `plink_${tag}${n}` });
    return { ok: true, status: 200, json: async () => ({ id: `plink_${tag}${n}`, short_url: `https://rzp.io/i/${tag}${n}` }) };
  };
  const paidEvent = (linkId, amount, extra = {}) => ({ event: "payment_link.paid", payload: {
    payment_link: { entity: { id: linkId, amount_paid: amount, currency: "INR", ...extra } },
    payment: { entity: { id: `pay_${linkId}`, amount } } } });

  await test("recharges are offered only when the gateway and its webhook secret are set", async () => {
    env({ CREDITS: "observe" });
    await assert.rejects(service.buy(asha, "pack_1000"), /not available yet/);
    assert.strictEqual((await service.summary(asha)).canBuy, false);
    env({ CREDITS: "observe", RAZORPAY_KEY_ID: "rzp_test_x", RAZORPAY_KEY_SECRET: "s", RAZORPAY_WEBHOOK_SECRET: "w" });
    assert.strictEqual((await service.summary(asha)).canBuy, true);
    await assert.rejects(service.buy(asha, "no-such-thing"), /does not exist/);
    await assert.rejects(service.buy(asha, "free"), /does not exist/, "the free plan is not for sale");
  });

  await test("a pack: our order, the gateway's page, and the credits only when it says paid — once, for the full amount", async () => {
    const calls = [];
    const before = (await service.balance(asha)).pack;
    const o = await service.buy(asha, "pack_5000", { fetchImpl: fakeGateway(calls) });
    assert.match(o.url, /^https:\/\/rzp\.io\//);
    assert.strictEqual(o.amountPaise, 44900);
    assert.strictEqual(calls[0].body.amount, 44900);
    assert.strictEqual(calls[0].body.notes.purpose, "wallet");
    assert.strictEqual(calls[0].body.accept_partial, false);
    const link = calls[0].id;
    assert.strictEqual((await service.balance(asha)).pack, before, "starting a payment adds nothing");
    // Paid too little: nothing is added.
    const low = await service.onWebhook(paidEvent(link, 100));
    assert.strictEqual(low.credited, false);
    assert.strictEqual((await service.balance(asha)).pack, before);
    // Paid in full.
    const ok = await service.onWebhook(paidEvent(link, 49900));
    assert.deepStrictEqual([ok.credited, ok.userId], [true, asha]);
    assert.strictEqual((await service.balance(asha)).pack, before + 5000);
    // The same event again (the gateway retries): nothing more.
    const again = await service.onWebhook(paidEvent(link, 49900));
    assert.strictEqual(again.credited, false);
    assert.strictEqual((await service.balance(asha)).pack, before + 5000);
    // A link that is not a wallet order belongs to the professionals' flow.
    assert.strictEqual(await service.onWebhook(paidEvent("plink_someone_elses", 100)), null);
    assert.strictEqual(await service.onWebhook({ event: "payment_link.expired" }), null);
  });

  await test("a plan is a 30-day pass: its credits for the month, live voice included", async () => {
    const u = await mk("planbuyer");
    const calls = [];
    await service.buy(u, "pro", { fetchImpl: fakeGateway(calls) });
    await service.onWebhook(paidEvent(calls[0].id, 49900));
    const b = await service.balance(u);
    assert.deepStrictEqual([b.plan.id, b.monthly, b.plan.liveVoice], ["pro", 5500, true]);
    const days = (Number(b.w.period_end) - Date.now()) / 86_400_000;
    assert.ok(days > 29.9 && days <= 30);
  });

  await test("a gateway failure adds nothing and says so plainly", async () => {
    const u = await mk("down");
    await assert.rejects(service.buy(u, "pack_1000", { fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }) }),
      /could not be opened/);
    assert.strictEqual((await db.one("SELECT status FROM wallet_orders WHERE user_id = $1", [u])).status, "failed");
  });

  // ---------------- enforcement ----------------
  await test("observe never refuses; enforce refuses live voice without a plan or credits, and an empty wallet", async () => {
    const u = await mk("poor");
    env({ CREDITS: "observe" });
    assert.deepStrictEqual(await service.allowed(u, "live"), { ok: true });
    env({ CREDITS: "enforce" });
    const noPlan = await service.allowed(u, "live");
    assert.deepStrictEqual([noPlan.ok, noPlan.code], [false, "plan"]);
    assert.strictEqual((await service.allowed(u, "turn")).ok, true, "the free daily credits still work");
    await service.charge(u, 100, "used the day's free credits");
    const empty = await service.allowed(u, "turn");
    assert.deepStrictEqual([empty.ok, empty.code], [false, "credits"]);
    await store.setPlan(u, "plus", 1500, { what: "t" });
    assert.strictEqual((await service.allowed(u, "live")).ok, true);
    await service.charge(u, 1500, "the month's credits");
    assert.strictEqual((await service.allowed(u, "live")).code, "credits");
    // What already happened is never refused after the fact: a charge takes what is there.
    const over = await service.charge(u, 50, "late");
    assert.deepStrictEqual([over.taken, over.short], [0, 50]);
  });

  await test("the owner's switch and tables win over the .env, and bad tables are refused by the admin route", async () => {
    env({ CREDITS: "off" });
    await store.setSetting("mode", "observe");
    assert.strictEqual(await service.mode(), "observe");
    await store.setSetting("prices", { typed_turn: 5 });
    const p = await service.table("prices");
    assert.deepStrictEqual([p.typed_turn, p.live_minute], [5, 320], "one price changed, the rest stand");
    await db.run("DELETE FROM billing_settings");
    await plain();
    await store.settings(true);
    assert.strictEqual(await service.mode(), "off");
  });

  await test("credits given by hand: a plan for a pilot customer, or a number of credits", async () => {
    env({ CREDITS: "observe" });
    const u = await mk("pilot");
    const a = await service.grant(u, { plan: "professional", days: 60, note: "pilot clinic" });
    assert.deepStrictEqual([a.plan.id, a.monthly], ["professional", 17000]);
    const b = await service.grant(u, { credits: 250 });
    assert.strictEqual(b.pack, 250);
    await assert.rejects(service.grant(u, {}), /plan or a number/);
  });

  await test("what the phone sees", async () => {
    env({ CREDITS: "observe", RAZORPAY_KEY_ID: "rzp_test_x", RAZORPAY_KEY_SECRET: "s", RAZORPAY_WEBHOOK_SECRET: "w" });
    const s = await service.summary(asha);
    assert.deepStrictEqual([s.enabled, s.enforced, s.canBuy, s.plan.id], [true, false, true, "plus"]);
    assert.strictEqual(s.credits.total, s.credits.free + s.credits.monthly + s.credits.pack);
    assert.strictEqual(s.plans.length, 4);
    assert.strictEqual(s.packs.length, 3);
    assert.ok(s.activity.some((a) => a.kind === "purchase" && a.credits === 5000));
    assert.ok(s.activity.every((a) => !("ref" in a)), "our order references stay on the server");
    assert.strictEqual(s.prices.live_minute, 320);
  });

  console.log("\nwallet — welcome credits, invites, the trial");
  const growth = require("../src/billing/growth");
  await db.run("DELETE FROM billing_settings");
  await store.settings(true);
  env({ CREDITS: "observe" });

  await store.setSetting("growth", { streakStep: 0 }); // the daily gift has its own test below
  await test("a new verified account: 30 free a day and 200 welcome credits, once", async () => {
    const u = await mk("new");
    const s = await service.summary(u);
    assert.deepStrictEqual([s.credits.free, s.credits.pack, s.credits.total], [30, 200, 230]);
    assert.deepStrictEqual([s.welcomed, s.welcome, s.paisePerCredit], [true, 200, 9.9], "200 credits are worth about Rs 20");
    const again = await service.summary(u);
    assert.deepStrictEqual([again.credits.pack, again.welcomed], [200, false], "not given twice");
    assert.strictEqual(s.low, false);
    assert.ok(s.activity.some((a) => a.what === "Welcome credits" && a.credits === 200));
  });

  await test("no verified number, no welcome credits (accounts cannot be farmed)", async () => {
    const u = Number((await db.one("INSERT INTO users (email, name, created_at) VALUES ($1,'n',$2) RETURNING id", [`w-${tag}-nonum@example.test`, Date.now()])).id);
    const s = await service.summary(u);
    assert.strictEqual(s.credits.pack, 0);
    assert.strictEqual(s.invite.needsNumber, true);
    assert.strictEqual(s.invite.canRedeem, false);
    const friend = await mk("host0");
    await assert.rejects(growth.redeem(u, await growth.codeFor(friend)), /Verify your phone number/);
  });

  await test("a number that was only typed earns nothing: no welcome, no invite credits, no trial, no daily gift (review, 2026-12-08)", async () => {
    await db.run("DELETE FROM billing_settings"); await store.settings(true);
    const u = await mk("typed");
    await db.run("UPDATE users SET phone_verified_method = 'typed', persona = 'advocate' WHERE id = $1", [u]);
    const s = await service.summary(u);
    assert.strictEqual(s.credits.pack, 0, "no welcome credits");
    assert.deepStrictEqual([s.invite.needsNumber, s.invite.canRedeem], [true, false]);
    assert.deepStrictEqual([s.trial.available, s.trial.needsNumber], [false, true]);
    const host = await mk("typed-host");
    await assert.rejects(growth.redeem(u, await growth.codeFor(host)), /Verify your phone number/);
    await assert.rejects(growth.startTrial(u), /Verify your phone number/);
    const d = await growth.daily(u, Date.parse("2026-12-01T06:00:00Z"));
    assert.deepStrictEqual([d.days, d.bonus], [0, 0], "no coming-back gift");
    await store.setSetting("growth", { streakStep: 0 }); // the daily gift has its own test below
    // The cap that brakes fresh sign-ups treats it as unverified too.
    const budget = require("../src/ops/budget");
    budget._reset();
    const saved = process.env.SPEND_DAILY_USD_UNVERIFIED;
    process.env.SPEND_DAILY_USD_UNVERIFIED = "0.5";
    await db.run("INSERT INTO ai_spend (at, user_id, feature, cost_usd) VALUES ($1,$2,'chat',0.6)", [Date.now(), u]);
    await assert.rejects(budget.check({ path: "/chat/completions", userId: u }), (e) => e.scope === "user");
    // PROVEN (a code was entered): everything opens, and the welcome arrives.
    await db.run("UPDATE users SET phone_verified_method = 'code' WHERE id = $1", [u]);
    budget._reset();
    await budget.check({ path: "/chat/completions", userId: u });
    if (saved === undefined) delete process.env.SPEND_DAILY_USD_UNVERIFIED; else process.env.SPEND_DAILY_USD_UNVERIFIED = saved;
    await db.run("DELETE FROM ai_spend WHERE user_id = $1", [u]);
    const after = await service.summary(u);
    assert.strictEqual(after.credits.pack, 200, "the welcome credits, now");
    assert.deepStrictEqual([after.trial.available, after.invite.needsNumber], [true, false]);
  });

  await test("an invite code: both get credits, once; not your own, not twice, not each other", async () => {
    const host = await mk("host"); const guest = await mk("guest");
    const code = await growth.codeFor(host);
    assert.match(code, /^[A-HJKMNP-Z2-9]{7}$/);
    assert.strictEqual(await growth.codeFor(host), code, "a person keeps one code");
    await assert.rejects(growth.redeem(host, code), /your own/);
    await assert.rejects(growth.redeem(guest, "NOPE123"), /not valid/);
    const r = await growth.redeem(guest, code.toLowerCase());
    assert.deepStrictEqual([r.friendCredits, r.referrerPaid], [200, true]);
    assert.strictEqual((await service.summary(guest)).credits.pack, 400, "welcome + invite");
    const hs = await service.summary(host);
    assert.deepStrictEqual([hs.credits.pack, hs.invite.joined, hs.invite.earned], [400, 1, 200]);
    await assert.rejects(growth.redeem(guest, code), /already been used/);
    await assert.rejects(growth.redeem(host, await growth.codeFor(guest)), /not valid/, "no invite in return");
  });

  await test("an old account cannot enter a code; a person is paid for 20 friends at most", async () => {
    const host = await mk("cap"); const old = await mk("old");
    await db.run("UPDATE users SET created_at = $2 WHERE id = $1", [old, Date.now() - 40 * 86_400_000]);
    await assert.rejects(growth.redeem(old, await growth.codeFor(host)), /first 30 days/);
    await store.setSetting("growth", { maxReferrals: 1, streakStep: 0 });
    const a = await mk("f1"); const b = await mk("f2");
    assert.strictEqual((await growth.redeem(a, await growth.codeFor(host))).referrerPaid, true);
    assert.strictEqual((await growth.redeem(b, await growth.codeFor(host))).referrerPaid, false);
    assert.strictEqual((await service.balance(b)).pack, 200, "the friend still gets theirs");
    await store.setSetting("growth", { streakStep: 0 });
  });

  await test("running low is flagged below 60 credits", async () => {
    await store.setSetting("growth", { welcome: 0, streakStep: 0 });
    const u = await mk("low");
    assert.strictEqual((await service.summary(u)).low, true, "30 free only");
    await store.setSetting("growth", { streakStep: 0 });
  });

  await test("the Professional trial: 14 days, once, for a practice on the Free plan", async () => {
    const doc = await mk("doc"); const person = await mk("person");
    await db.run("UPDATE users SET persona = 'doctor' WHERE id = $1", [doc]);
    await db.run("UPDATE users SET persona = 'personal' WHERE id = $1", [person]);
    assert.strictEqual((await service.summary(person)).trial.available, false);
    await assert.rejects(growth.startTrial(person), /not available/);
    const before = await service.summary(doc);
    assert.deepStrictEqual([before.trial.available, before.trial.days], [true, 14]);
    await growth.startTrial(doc);
    const s = await service.summary(doc);
    assert.deepStrictEqual([s.plan.id, s.plan.liveVoice, s.credits.monthly, s.trial.available], ["professional", true, 3000, false]);
    assert.ok(Math.abs(s.plan.periodEnd - (Date.now() + 14 * 86_400_000)) < 60_000);
    await db.run("UPDATE wallets SET period_end = $2 WHERE user_id = $1", [doc, Date.now() - 1000]);
    assert.strictEqual((await service.summary(doc)).plan.id, "free", "the trial ends by itself");
    await assert.rejects(growth.startTrial(doc), /not available/, "once");
  });

  await test("the trial needs a verified number, and a number gets one trial whatever the account", async () => {
    const noNum = Number((await db.one(
      "INSERT INTO users (email, name, persona, created_at) VALUES ($1,'n','advocate',$2) RETURNING id",
      [`w-${tag}-trialnonum@example.test`, Date.now()])).id);
    const t = (await service.summary(noNum)).trial;
    assert.deepStrictEqual([t.available, t.needsNumber], [false, true]);
    await assert.rejects(growth.startTrial(noNum), /Verify your phone number/);
    // Two practices on one number: the second is refused.
    const a = await mk("trial-a"); const b = await mk("trial-b");
    await db.run("UPDATE users SET persona = 'business' WHERE id = ANY($1)", [[a, b]]);
    const phone = (await db.one("SELECT phone_number FROM users WHERE id = $1", [a])).phone_number;
    await growth.startTrial(a);
    // The number moves to the second account (the first gave it up).
    await db.run("UPDATE users SET phone_number = NULL, phone_verified_at = NULL WHERE id = $1", [a]);
    await db.run("UPDATE users SET phone_number = $2 WHERE id = $1", [b, phone]);
    assert.strictEqual((await service.summary(b)).trial.available, false);
    await assert.rejects(growth.startTrial(b), /not available/);
  });

  // Review, 2026-12-08: trials started before the marks existed are not in
  // wallet_trial_phones, and the marks were keyed with JWT_SECRET.
  await test("the trial marks have their own key and are rebuilt from the ledger: an earlier trial still counts, and rotating JWT_SECRET changes nothing", async () => {
    const saved = { own: process.env.PHONE_HASH_SECRET, jwt: process.env.JWT_SECRET };
    try {
      process.env.PHONE_HASH_SECRET = "p".repeat(64);
      const h = growth._phoneHash("+919845012345");
      process.env.JWT_SECRET = "rotated-" + "j".repeat(40);
      assert.strictEqual(growth._phoneHash("+919845012345"), h, "the mark does not depend on JWT_SECRET");
      assert.strictEqual(growth._phoneHash("+91 98450-12345"), h, "nor on how the number is written");
      process.env.PHONE_HASH_SECRET = "q".repeat(64);
      assert.notStrictEqual(growth._phoneHash("+919845012345"), h);
      // A trial from before the marks: only its ledger row exists.
      const early = await mk("trial-early");
      await db.run("UPDATE users SET persona = 'doctor' WHERE id = $1", [early]);
      const phone = (await db.one("SELECT phone_number FROM users WHERE id = $1", [early])).phone_number;
      await db.run("INSERT INTO wallet_ledger (user_id, at, kind, credits, what, ref) VALUES ($1,$2,'grant',3000,'Professional plan, 7-day trial',$3)",
        [early, Date.now() - 40 * 86_400_000, `trial-${early}`]);
      await db.run("DELETE FROM wallet_trial_phones");
      await db.run("DELETE FROM billing_settings WHERE key = 'trial_marks_key'");
      assert.ok((await growth._rebuildTrialMarks()) >= 1);
      assert.ok(await db.one("SELECT 1 FROM wallet_trial_phones WHERE phone_hash = $1", [growth._phoneHash(phone)]), "its number is marked now");
      assert.strictEqual(await growth._rebuildTrialMarks(), 0, "once for this key");
      // The number moves to a new account: no second trial.
      await db.run("UPDATE users SET phone_number = NULL, phone_verified_at = NULL WHERE id = $1", [early]);
      const next = await mk("trial-next");
      await db.run("UPDATE users SET persona = 'doctor', phone_number = $2 WHERE id = $1", [next, phone]);
      assert.strictEqual((await service.summary(next)).trial.available, false);
      await assert.rejects(growth.startTrial(next), /not available/);
      // The key is changed: the marks are rebuilt under the new one.
      await db.run("UPDATE users SET phone_number = NULL WHERE id = $1", [next]);
      await db.run("UPDATE users SET phone_number = $2, phone_verified_at = $3 WHERE id = $1", [early, phone, Date.now()]);
      process.env.PHONE_HASH_SECRET = "r".repeat(64);
      assert.ok((await growth._rebuildTrialMarks()) >= 1);
      assert.ok(await db.one("SELECT 1 FROM wallet_trial_phones WHERE phone_hash = $1", [growth._phoneHash(phone)]), "marked under the new key");
    } finally {
      if (saved.own === undefined) delete process.env.PHONE_HASH_SECRET; else process.env.PHONE_HASH_SECRET = saved.own;
      process.env.JWT_SECRET = saved.jwt;
      await db.run("DELETE FROM billing_settings WHERE key = 'trial_marks_key'");
      await growth._rebuildTrialMarks();
    }
  });

  // Review, 2026-12-08: the paid plans' daily allowance went from 100 to
  // 20/30/50 and applied at once to passes already paid for.
  await test("a pass bought before 2026-12-09 keeps 100 a day until it ends; a new purchase gets the new allowance", async () => {
    await db.run("DELETE FROM billing_settings"); await store.settings(true);
    await store.setSetting("growth", { welcome: 0, streakStep: 0 });
    env({ CREDITS: "enforce" });
    const old = await mk("kept-plus");
    // As it was bought before the release: the plan, no allowance recorded.
    await store.setPlan(old, "plus", 1500, { what: "Plus plan, 30 days" });
    assert.strictEqual((await db.one("SELECT plan_free_daily FROM wallets WHERE user_id = $1", [old])).plan_free_daily, null);
    const lapsed = await mk("kept-lapsed");
    await store.setPlan(lapsed, "pro", 5000, { what: "Pro plan, 30 days", now: Date.now() - 31 * 86_400_000 });
    await store._keepPaidAllowances();
    let s = await service.summary(old);
    assert.deepStrictEqual([s.plan.id, s.credits.freeDaily, s.credits.free, s.credits.monthly], ["plus", 100, 100, 1500], "what was paid for");
    // It is spent from, at the kept allowance.
    await service.charge(old, 60, "test");
    s = await service.summary(old);
    assert.deepStrictEqual([s.credits.free, s.credits.monthly], [40, 1500]);
    // Once only: a later run does not hand 100 a day to a new purchase.
    const fresh = await mk("new-plus");
    await store.setPlan(fresh, "plus", 2000, { what: "Plus plan, 30 days", freeDaily: 20 });
    await store._keepPaidAllowances();
    assert.strictEqual((await service.summary(fresh)).credits.freeDaily, 20);
    // A pass that had already ended is simply Free.
    assert.deepStrictEqual([(await service.summary(lapsed)).plan.id, (await service.summary(lapsed)).credits.freeDaily], ["free", 30]);
    // When the kept pass ends: Free; bought again: the new allowance.
    await db.run("UPDATE wallets SET period_end = $2 WHERE user_id = $1", [old, Date.now() - 1000]);
    s = await service.summary(old);
    assert.deepStrictEqual([s.plan.id, s.credits.freeDaily], ["free", 30]);
    assert.strictEqual((await db.one("SELECT plan_free_daily FROM wallets WHERE user_id = $1", [old])).plan_free_daily, null);
    await service.grant(old, { plan: "plus" });
    s = await service.summary(old);
    assert.deepStrictEqual([s.plan.id, s.credits.freeDaily, s.credits.monthly], ["plus", 20, 2000]);
    // The plans on sale show the new allowances to everyone.
    assert.deepStrictEqual(s.plans.filter((p) => p.pricePaise > 0).map((p) => p.freeDaily), [20, 30, 50]);
    env({ CREDITS: "observe" });
  });

  await test("coming back: a gift that grows with the days in a row, once a day, 100 more on day 7", async () => {
    await db.run("DELETE FROM billing_settings"); await store.settings(true);
    const u = await mk("streak");
    const day = (n) => Date.parse("2026-12-01T06:00:00Z") + n * 86_400_000;
    const d1 = await growth.daily(u, day(0));
    assert.deepStrictEqual([d1.days, d1.bonus, d1.justEarned, d1.tomorrow], [1, 5, true, 10]);
    const same = await growth.daily(u, day(0) + 3600_000);
    assert.deepStrictEqual([same.days, same.bonus, same.justEarned], [1, 0, false], "once a day");
    const both = await Promise.all([growth.daily(u, day(1)), growth.daily(u, day(1))]);
    assert.strictEqual(both.filter((x) => x.justEarned).length, 1, "two requests at once earn it once");
    let last;
    for (let n = 2; n <= 6; n++) last = await growth.daily(u, day(n));
    assert.deepStrictEqual([last.days, last.bonus, last.weekAt], [7, 125, 14], "25 + 100 on the seventh day");
    assert.strictEqual((await service.balance(u)).pack, 5 + 10 + 15 + 20 + 25 + 25 + 125);
    const missed = await growth.daily(u, day(9));
    assert.deepStrictEqual([missed.days, missed.bonus], [1, 5], "a missed day starts again");
    const noNumber = Number((await db.one("INSERT INTO users (email, name, created_at) VALUES ($1,'n',$2) RETURNING id", [`w-${tag}-nostreak@example.test`, Date.now()])).id);
    assert.strictEqual((await growth.daily(noNumber, day(0))).justEarned, false);
    const s = await service.summary(u);
    assert.ok(s.streak && typeof s.streak.days === "number");
  });

  await test("the owner's funnel counts sign-ups, credit users, trials, invites and buyers", async () => {
    const f = await growth.funnel();
    assert.ok(f.signups30 >= 5 && f.verified30 >= 5 && f.referrals >= 3 && f.trials30 >= 1 && f.welcomes30 >= 1);
    assert.ok(f.buyers >= 1);
  });

  await test("erasing an account lists the invite tables", () => {
    const names = growth.USER_TABLES.map((t) => t.join("."));
    assert.deepStrictEqual(names, ["referral_codes.user_id", "referrals.referred_id", "wallet_streaks.user_id"]);
  });

  console.log("\nwallet — paid-only features and the free pool");
  await require("../src/ops/spend").migrate(db.run);
  /** Runs fn as inside user [uid]'s own HTTP request (what spend.currentUser() reads). */
  const asUser = (uid, fn) => new Promise((resolve, reject) => {
    require("../src/ops/spend").bind()({ user: { sub: String(uid) } }, {}, () => {
      Promise.resolve().then(fn).then(resolve, reject);
    });
  });

  await test("pictures and AI phone calls are for paying accounts only (enforce); gifts do not count as paying", async () => {
    await db.run("DELETE FROM billing_settings"); await store.settings(true);
    const u = await mk("paidonly");
    env({ CREDITS: "observe" });
    assert.strictEqual((await service.allowed(u, "image")).ok, true, "observe never refuses");
    env({ CREDITS: "enforce" });
    await store.addPack(u, 5000, { what: "Welcome credits" }); // a gift, not a purchase
    for (const action of ["image", "call"]) {
      const r = await service.allowed(u, action);
      assert.deepStrictEqual([r.ok, r.code], [false, "plan"], action);
      assert.match(r.message, /paid plans/);
    }
    assert.strictEqual((await service.allowed(u, "live")).code, "plan");
    // A paid order makes bought credits count.
    await db.run(`INSERT INTO wallet_orders (user_id, sku, amount_paise, status, created_at, paid_at) VALUES ($1,'pack_1000',9900,'paid',$2,$2)`, [u, Date.now()]);
    assert.strictEqual((await service.allowed(u, "image")).ok, true);
    const v = await mk("paidplan");
    await store.setPlan(v, "plus", 2000, { what: "t" });
    assert.strictEqual((await service.allowed(v, "call")).ok, true, "a paid plan");
    // The server says no to the call itself, not only the app.
    const src = require("fs").readFileSync(require("path").join(__dirname, "../src/agents/agentCall.js"), "utf8");
    assert.match(src, /allowed\(userId, "call"\)/);
    const tools = require("fs").readFileSync(require("path").join(__dirname, "../src/tools/builtins.js"), "utf8");
    assert.match(tools, /allowed\(ctx\.userId, "image"\)/);
    env({ CREDITS: "observe" });
  });

  // Review, 2026-12-08: only the voice tool checked; the studio, posters
  // and photo edits made pictures for Free accounts all the same.
  await test("pictures are refused at the image call itself, whichever feature asks: generation, the studio's edit, a photo edit", async () => {
    await db.run("DELETE FROM billing_settings"); await store.settings(true);
    await store.setSetting("growth", { welcome: 0, streakStep: 0 });
    const spend = require("../src/ops/spend");
    const gate = require("../src/services/imageGate");
    const free = await mk("img-free");
    const paid = await mk("img-paid");
    await store.setPlan(paid, "plus", 2000, { what: "t", freeDaily: 20 });
    const jpeg = Buffer.from("ffd8ffe000104a46494600010100000100010000ffd9", "hex");
    const doors = {
      "generateImage": () => require("../src/services/imagegen").generateImage("a red kite over a green field"),
      "editImage (the studio, try-on, posters)": () => require("../src/services/imageEdit").editImage({ instruction: "make the sky blue", images: [{ buffer: jpeg, mime: "image/jpeg" }] }),
      "editPhoto (edit my photo)": () => require("../src/services/photoEdit").editPhoto({ buffer: jpeg, mime: "image/jpeg", instruction: "remove the background" }),
    };
    env({ CREDITS: "enforce" });
    for (const [name, open] of Object.entries(doors)) {
      const e = await spend.as(free, () => { /* a request of theirs */ }) || null;
      assert.strictEqual(e, null);
      // As the Free person's own request (the request context carries who it is).
      const refused = await asUser(free, open).then(() => null, (x) => x);
      assert.ok(refused, `${name}: a Free account made a picture`);
      assert.match(refused.message, /paid plans/, `${name}: ${refused.message}`);
      // A paying account gets past the gate (and then fails for want of a
      // provider or a real photo here, which is not the gate's doing).
      const other = await asUser(paid, open).then(() => null, (x) => x);
      assert.ok(!other || !/paid plans/.test(other.message), `${name}: a paying account was refused`);
    }
    // The error the app and the routes understand.
    const err = await asUser(free, () => gate.check()).then(() => null, (x) => x);
    assert.deepStrictEqual([err.name, err.status, err.http, err.code], ["PlanRequired", 402, 402, "plan"]);
    // The server's own pictures (quote cards, offer photos) are nobody's request.
    await gate.check();
    await asUser(free, () => spend.background(() => gate.check()));
    // Observe never refuses.
    env({ CREDITS: "observe" });
    await asUser(free, () => gate.check());
    // And the server's own picture jobs are marked as such.
    const read = (f) => require("fs").readFileSync(require("path").join(__dirname, "..", f), "utf8");
    for (const f of ["src/offers/images.js", "src/quotecards/service.js"]) {
      assert.match(read(f), /spend"\)\.background\(/, `${f} makes its pictures as the server's own work`);
    }
  });

  await test("the free pool: max(floor, 30% of 30 days' net revenue / 30); net = gross / 1.18 minus the gateway fee", async () => {
    const pool = require("../src/billing/pool");
    pool._reset();
    await db.run("DELETE FROM wallet_orders WHERE status = 'paid'");
    await db.run("DELETE FROM ai_spend WHERE at >= $1", [Date.now() - (Date.now() % 86_400_000)]);
    let t = await pool.today();
    assert.deepStrictEqual([t.capInr, t.usedInr, t.revenue30.netInr], [100, 0, 0], "no revenue: the floor");
    const buyer = await mk("pool-buyer");
    // ₹1,18,000 by Razorpay and ₹1,18,000 by Play in the last 30 days.
    await db.run(`INSERT INTO wallet_orders (user_id, sku, amount_paise, provider, status, created_at, paid_at)
      VALUES ($1,'pro',11800000,'razorpay','paid',$2,$2), ($1,'pro',11800000,'play','paid',$2,$2)`, [buyer, Date.now()]);
    t = await pool.today();
    // 100000 - 2784.8 + 100000 - 17700 = 179515.2 net; 30% / 30 = 1795.15
    assert.strictEqual(t.revenue30.netInr, 179515.2);
    assert.strictEqual(t.capInr, 1795.15);
    await db.run("DELETE FROM wallet_orders WHERE user_id = $1", [buyer]);
  });

  await test("the free pool refuses Free users once used up (enforce), never paying users; observe only counts", async () => {
    const pool = require("../src/billing/pool");
    const budget = require("../src/ops/budget");
    pool._reset(); budget._reset();
    const free = await mk("pool-free");
    const payer = await mk("pool-payer");
    await store.setPlan(payer, "pro", 5500, { what: "t" });
    // Free users have cost ₹100.32 today (1.14 USD at 88): the floor is used up.
    await db.run("INSERT INTO ai_spend (at, user_id, feature, model, cost_usd) VALUES ($1,$2,'chat','m',1.14)", [Date.now(), free]);
    await db.run("INSERT INTO ai_spend (at, user_id, feature, model, cost_usd) VALUES ($1,$2,'chat','m',5)", [Date.now(), payer]);
    const t = await pool.today();
    assert.strictEqual(t.usedInr, 100.32, "a paying user's cost is not in the pool");
    env({ CREDITS: "observe" });
    await pool.check(free);
    env({ CREDITS: "enforce" });
    pool._reset();
    await assert.rejects(pool.check(free), (e) => e.status === 402 && e.message === "Today's free answers are used up. Upgrade, or come back tomorrow.");
    await pool.check(payer);
    // Through the spend brake every AI call passes (dollar caps lifted for the test).
    process.env.SPEND_DAILY_USD_USER = "100"; process.env.SPEND_DAILY_USD_GLOBAL = "1000";
    await assert.rejects(budget.check({ userId: free }), (e) => e.scope === "free_pool");
    await budget.check({ userId: payer });
    delete process.env.SPEND_DAILY_USD_USER; delete process.env.SPEND_DAILY_USD_GLOBAL;
    env({ CREDITS: "off" });
    pool._reset();
    await pool.check(free); // the wallet is off: nobody is on a plan, the pool is not used
    await db.run("DELETE FROM ai_spend WHERE user_id = ANY($1)", [[free, payer]]);
    env({ CREDITS: "observe" });
  });

  // Review, 2026-12-08: the floor is Rs 100 a day and one account could cost
  // Rs 264, so a few throwaway accounts emptied the pool for everyone; and
  // the check also stopped the server's own work for Free users.
  const poolDay = async (fn) => {
    const pool = require("../src/billing/pool");
    const budget = require("../src/ops/budget");
    const today0 = Date.now() - (Date.now() % 86_400_000);
    await db.run("DELETE FROM ai_spend WHERE at >= $1", [today0]);
    await db.run("DELETE FROM wallet_orders WHERE status = 'paid'");
    pool._reset(); budget._reset();
    process.env.SPEND_DAILY_USD_USER = "100"; process.env.SPEND_DAILY_USD_GLOBAL = "1000"; process.env.SPEND_DAILY_USD_UNVERIFIED = "100";
    env({ CREDITS: "enforce" });
    try {
      await fn(pool, budget);
    } finally {
      delete process.env.SPEND_DAILY_USD_USER; delete process.env.SPEND_DAILY_USD_GLOBAL; delete process.env.SPEND_DAILY_USD_UNVERIFIED;
      await db.run("DELETE FROM ai_spend WHERE at >= $1", [today0]);
      pool._reset(); budget._reset();
      env({ CREDITS: "observe" });
    }
  };
  const cost = (uid, usd, feature = "chat") =>
    db.run("INSERT INTO ai_spend (at, user_id, feature, model, cost_usd) VALUES ($1,$2,$3,'m',$4)", [Date.now(), uid, feature, usd]);
  const USED_UP = (e) => e.status === 402 && e.scope === "free_pool" && /free answers are used up/.test(e.message);

  await test("one account cannot empty the pool: its own share (Rs 8) stops it, and everyone else is still answered", async () => {
    await poolDay(async (pool) => {
      const greedy = await mk("pool-greedy");
      const other = await mk("pool-other");
      assert.deepStrictEqual([pool.cfg().userInr, pool.cfg().unverifiedInr, pool.cfg().unverifiedShare], [8, 3, 0.3]);
      await cost(greedy, 0.08); // Rs 7.04: inside the share
      await pool.check(greedy);
      await cost(greedy, 0.02); // Rs 8.80 in all
      pool._reset();
      await assert.rejects(pool.check(greedy), USED_UP);
      const t = await pool.today();
      assert.deepStrictEqual([t.usedInr, t.capInr, t.userInr], [8.8, 100, 8], "the pool itself is nowhere near used");
      await pool.check(other);
      // The share is a setting.
      process.env.FREE_POOL_USER_INR_DAY = "20";
      pool._reset();
      try { await pool.check(greedy); } finally { delete process.env.FREE_POOL_USER_INR_DAY; }
    });
  });

  await test("an unverified account has a smaller share (Rs 3), a typed number is unverified, and unverified accounts together cannot use the proven users' part", async () => {
    await poolDay(async (pool) => {
      const mkUnverified = async (name) => {
        const u = await mk(name);
        await db.run("UPDATE users SET phone_number = NULL, phone_verified_at = NULL WHERE id = $1", [u]);
        return u;
      };
      const one = await mkUnverified("pool-unv");
      await cost(one, 0.03); // Rs 2.64
      await pool.check(one);
      await cost(one, 0.01); // Rs 3.52
      pool._reset();
      await assert.rejects(pool.check(one), USED_UP);
      const typed = await mk("pool-typed");
      await db.run("UPDATE users SET phone_verified_method = 'typed' WHERE id = $1", [typed]);
      await cost(typed, 0.04); // Rs 3.52: over an unverified share, under a proven one
      pool._reset();
      await assert.rejects(pool.check(typed), USED_UP);
      // Throwaway accounts, each inside its own share: 10 x Rs 2.64 with the
      // two above is Rs 33.44, past the Rs 30 unverified accounts may use.
      for (let i = 0; i < 10; i++) await cost(await mkUnverified(`pool-throw${i}`), 0.03);
      pool._reset();
      const t = await pool.today();
      assert.deepStrictEqual([t.unverifiedCapInr, t.unverifiedUsedInr, t.usedInr], [30, 33.44, 33.44]);
      const fresh = await mkUnverified("pool-fresh");
      await assert.rejects(pool.check(fresh), USED_UP, "a new throwaway account gets nothing more");
      const proven = await mk("pool-proven");
      await pool.check(proven); // the rest of the pool is theirs
    });
  });

  await test("opening voice sessions does not use up a share: only what was spoken counts", async () => {
    await poolDay(async (pool) => {
      const u = await mk("pool-voice");
      for (let i = 0; i < 30; i++) await cost(u, 0.02, "voice_session"); // Rs 52.80 of reservations
      await pool.check(u);
      assert.strictEqual((await pool.today()).usedInr, 0, "reservations are not money spent");
      assert.strictEqual((await pool.mine(u, Date.now())).usedInr, 0);
      await cost(u, 0.1, "voice_turn"); // Rs 8.80 really spoken
      pool._reset();
      await assert.rejects(pool.check(u), USED_UP);
    });
  });

  await test("the server's own work for a Free user is counted in the pool and never refused by it; what they ask for is", async () => {
    await poolDay(async (pool, budget) => {
      const spend = require("../src/ops/spend");
      const u = await mk("pool-bg");
      await cost(u, 0.2); // Rs 17.60: far past the share
      await assert.rejects(budget.check({ path: "/chat/completions", userId: u }), (e) => e.scope === "free_pool");
      // A reminder, the morning brief, a memory, a summary:
      await spend.background(() => budget.check({ path: "/chat/completions", userId: u }));
      await spend.as(u, () => budget.check({ path: "/chat/completions" }));
      assert.strictEqual(spend.isBackground(), false, "the mark does not leak out");
      // ...and the places that do that work are marked.
      const read = (f) => require("fs").readFileSync(require("path").join(__dirname, "..", f), "utf8");
      for (const f of ["src/agents/memory.js", "src/commitments/service.js", "src/memory/learning.js", "src/memory/episodes.js",
        "src/memory/embeddings.js", "src/services/briefScript.js", "src/proactive/scheduler.js"]) {
        assert.match(read(f), /spend"\)\.background\(/, `${f} does its work as background`);
      }
      // The dollar caps still stop background work.
      process.env.SPEND_DAILY_USD_USER = "0.1";
      budget._reset();
      await assert.rejects(spend.background(() => budget.check({ path: "/chat/completions", userId: u })), (e) => e.scope === "user");
      process.env.SPEND_DAILY_USD_USER = "100";
      // Observe: counted, said once in the log, nobody refused.
      env({ CREDITS: "observe" });
      pool._reset(); budget._reset();
      await budget.check({ path: "/chat/completions", userId: u });
    });
  });

  await test("observe mode is remembered from its first day, and after seven days the admin inbox is reminded to switch to enforce", async () => {
    const alerts = require("../src/ops/alerts");
    await db.run("DELETE FROM billing_settings WHERE key = 'observe_since'"); await store.settings(true);
    await db.run("DELETE FROM developer_feedback WHERE summary LIKE 'The wallet has been in observe mode%'");
    const day0 = Date.parse("2026-12-09T06:00:00Z");
    const inbox = () => db.query("SELECT summary, details FROM developer_feedback WHERE summary LIKE 'The wallet has been in observe mode%'");
    env({ CREDITS: "off" });
    assert.strictEqual(await alerts.checkWalletObserve({ now: day0 }), null, "not observing: nothing to remember");
    env({ CREDITS: "observe" });
    assert.deepStrictEqual(await alerts.checkWalletObserve({ now: day0 }), { since: day0, due: false });
    assert.deepStrictEqual(await alerts.checkWalletObserve({ now: day0 + 6.9 * 86_400_000 }), { since: day0, due: false });
    assert.strictEqual((await inbox()).length, 0, "nothing before the seventh day");
    assert.deepStrictEqual(await alerts.checkWalletObserve({ now: day0 + 7 * 86_400_000 }), { since: day0, due: true });
    const said = await inbox();
    assert.strictEqual(said.length, 1);
    assert.match(said[0].summary, /in observe mode for 7 days: review it and switch to enforce/);
    assert.match(said[0].details, /In observe since 2026-12-09\..*CREDITS=enforce/);
    // Switched to enforce: the date is forgotten, so a later observe starts its own week.
    env({ CREDITS: "enforce" });
    assert.strictEqual(await alerts.checkWalletObserve({ now: day0 + 8 * 86_400_000 }), null);
    env({ CREDITS: "observe" });
    assert.deepStrictEqual(await alerts.checkWalletObserve({ now: day0 + 9 * 86_400_000 }), { since: day0 + 9 * 86_400_000, due: false });
    await db.run("DELETE FROM billing_settings WHERE key = 'observe_since'"); await store.settings(true);
  });

  await test("admin economics: credits counted beside the real AI cost per day, and the free pool", async () => {
    const u = await mk("econ");
    await store.addPack(u, 1000, { what: "t" });
    await service.charge(u, 400, "test turn");
    await db.run("INSERT INTO ai_spend (at, user_id, feature, model, cost_usd) VALUES ($1,$2,'chat','m',0.5)", [Date.now(), u]);
    const express = require("express");
    const app = express(); app.use(express.json()); app.use("/w", require("../src/billing/admin"));
    const server = await new Promise((r) => { const sv = app.listen(0, "127.0.0.1", () => r(sv)); });
    try {
      const j = await (await fetch(`http://127.0.0.1:${server.address().port}/w/economics?days=2`)).json();
      const today = j.rows[0];
      assert.ok(today.credits >= 400 && today.userCostInr >= 44, JSON.stringify(today));
      assert.ok(today.inrPerCredit > 0);
      assert.strictEqual(j.assumedInrPerCredit, 0.0285);
      assert.ok(j.pool && j.pool.capInr >= 100);
    } finally {
      server.close();
      await db.run("DELETE FROM ai_spend WHERE user_id = $1", [u]);
    }
  });

  console.log("\nwallet — Google Play purchases");
  {
    const play = require("../src/billing/play");
    const { privateKey } = require("crypto").generateKeyPairSync("rsa", { modulusLength: 2048 });
    const sa = JSON.stringify({ client_email: "play@test.iam", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) });
    // Google, faked: a token endpoint and one purchase per token.
    const purchases = new Map();
    const consumed = [];
    const google = async (url, init = {}) => {
      const u = String(url);
      const json = (status, body) => new Response(JSON.stringify(body), { status });
      if (u.includes("oauth2.googleapis.com/token")) return json(200, { access_token: "at", expires_in: 3600 });
      if (u.endsWith(":consume")) { consumed.push(u); return json(200, {}); }
      const tok = decodeURIComponent(u.split("/tokens/")[1] || "");
      return purchases.has(tok) ? json(200, purchases.get(tok)) : json(404, {});
    };

    await test("without a service account, Play purchases are off and the wallet says so", async () => {
      delete process.env.GOOGLE_PLAY_SERVICE_ACCOUNT;
      assert.strictEqual(play.configured(), false);
    });

    process.env.GOOGLE_PLAY_SERVICE_ACCOUNT = Buffer.from(sa).toString("base64");
    env({ CREDITS: "observe" });
    const ravi = await mk("play-ravi");
    const meera = await mk("play-meera");

    await test("a Play purchase is checked with Google, credited once, then consumed", async () => {
      play._reset();
      purchases.set("tok-1", { purchaseState: 0, orderId: "GPA.1", obfuscatedExternalAccountId: String(ravi) });
      const before = (await service.balance(ravi)).total;
      const r = await play.redeem(ravi, { productId: "pack_5000", purchaseToken: "tok-1" }, { fetchImpl: google });
      assert.deepStrictEqual([r.credited, r.repeat], [true, false]);
      assert.strictEqual((await service.balance(ravi)).total - before, 5000);
      assert.strictEqual(consumed.length, 1);
      const again = await play.redeem(ravi, { productId: "pack_5000", purchaseToken: "tok-1" }, { fetchImpl: google });
      assert.deepStrictEqual([again.credited, again.repeat], [false, true]);
      assert.strictEqual((await service.balance(ravi)).total - before, 5000, "never twice");
    });

    await test("another account's purchase token is refused", async () => {
      await assert.rejects(play.redeem(meera, { productId: "pack_5000", purchaseToken: "tok-1" }, { fetchImpl: google }),
        (e) => e.code === "account");
      purchases.set("tok-2", { purchaseState: 0, orderId: "GPA.2", obfuscatedExternalAccountId: String(ravi) });
      await assert.rejects(play.redeem(meera, { productId: "pack_1000", purchaseToken: "tok-2" }, { fetchImpl: google }),
        (e) => e.code === "account");
    });

    await test("pending, cancelled and unknown purchases add nothing", async () => {
      purchases.set("tok-p", { purchaseState: 2, obfuscatedExternalAccountId: String(meera) });
      purchases.set("tok-c", { purchaseState: 1, obfuscatedExternalAccountId: String(meera) });
      const before = (await service.balance(meera)).total;
      await assert.rejects(play.redeem(meera, { productId: "pack_1000", purchaseToken: "tok-p" }, { fetchImpl: google }), (e) => e.code === "pending");
      await assert.rejects(play.redeem(meera, { productId: "pack_1000", purchaseToken: "tok-c" }, { fetchImpl: google }), (e) => e.code === "cancelled");
      await assert.rejects(play.redeem(meera, { productId: "pack_1000", purchaseToken: "tok-x" }, { fetchImpl: google }), (e) => e.code === "unknown");
      await assert.rejects(play.redeem(meera, { productId: "gold", purchaseToken: "tok-c" }, { fetchImpl: google }), (e) => e.code === "sku");
      assert.strictEqual((await service.balance(meera)).total, before);
    });

    await test("a plan bought on Play becomes the account's plan", async () => {
      purchases.set("tok-plan", { purchaseState: 0, orderId: "GPA.3", obfuscatedExternalAccountId: String(meera) });
      const r = await play.redeem(meera, { productId: "plus", purchaseToken: "tok-plan" }, { fetchImpl: google });
      assert.strictEqual(r.credited, true);
      assert.strictEqual((await service.summary(meera)).plan.id, "plus");
    });
    delete process.env.GOOGLE_PLAY_SERVICE_ACCOUNT;
  }

  env({});
  console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
  setTimeout(() => process.exit(process.exitCode || 0), 50).unref();
})();
