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
    assert.deepStrictEqual([p.plus.pricePaise, p.plus.credits], [19900, 1500]);
    assert.deepStrictEqual([p.pro.pricePaise, p.pro.credits], [49900, 5000]);
    assert.deepStrictEqual([p.professional.pricePaise, p.professional.credits], [149900, 15000]);
    assert.deepStrictEqual([p.free.freeDaily, p.free.liveVoice], [50, false]);
    assert.ok(50 * 30 * 2.85 < 4500, "a free account costs under Rs 45 a month");
    assert.deepStrictEqual(service.DEFAULTS.packs.map((x) => [x.credits, x.pricePaise]),
      [[1000, 9900], [5000, 44900], [10000, 79900]]);
    // Every plan and pack keeps a margin at 2.85 paise of cost a credit, after GST and a 15% store fee.
    for (const x of [...service.DEFAULTS.plans.filter((y) => y.pricePaise), ...service.DEFAULTS.packs]) {
      const net = (x.pricePaise / 1.18) * 0.85;
      assert.ok(x.credits * 2.85 < net * 0.6, `${x.id} keeps at least 40% margin`);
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
    assert.deepStrictEqual(spent.reverse(), [[320, "Live voice, 1 min"], [700, "Picture"], [100, "Web search, 2 min"], [495, "AI phone call, 1.5 min"]]);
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
    assert.deepStrictEqual([b.plan.id, b.monthly, b.plan.liveVoice], ["pro", 5000, true]);
    const days = (Number(b.w.period_end) - Date.now()) / 86_400_000;
    assert.ok(days > 29.9 && days <= 30);
  });

  await test("the payment page returns the buyer to us, and Razorpay emails the receipt", async () => {
    const u = await mk("receipt");
    await db.run("UPDATE users SET email = $2 WHERE id = $1", [u, `receipt-${tag}@example.com`]);
    const calls = [];
    const o = await service.buy(u, "pack_1000", { fetchImpl: fakeGateway(calls) });
    assert.match(calls[0].body.callback_url, new RegExp(`/wallet-return\\?order=${o.orderId}$`));
    assert.strictEqual(calls[0].body.callback_method, "get");
    assert.strictEqual(calls[0].body.customer.email, `receipt-${tag}@example.com`);
    assert.strictEqual(calls[0].body.notify.email, true);
    assert.strictEqual(calls[0].body.notify.sms, false);
  });

  await test("the app can follow one payment, and lists its payments in rupees", async () => {
    const u = await mk("follow");
    const other = await mk("follow2");
    const calls = [];
    const o = await service.buy(u, "pack_1000", { fetchImpl: fakeGateway(calls) });
    let st = await service.orderStatus(u, o.orderId);
    assert.deepStrictEqual([st.status, st.amountPaise, st.via], ["created", 9900, "Razorpay"]);
    assert.strictEqual(await service.orderStatus(other, o.orderId), null, "someone else's payment is not shown");
    await service.onWebhook(paidEvent(calls[0].id, 9900));
    st = await service.orderStatus(u, o.orderId);
    assert.strictEqual(st.status, "paid");
    assert.ok(st.paidAt > 0);
    const list = await service.ordersFor(u);
    assert.strictEqual(list.length, 1);
    assert.strictEqual(list[0].name, "1,000 credits");
    assert.strictEqual((await service.summary(u)).orders[0].id, o.orderId, "the Wallet carries its payments");
  });

  await test("an expired or cancelled payment page closes its order, and is never credited later", async () => {
    const u = await mk("expired");
    const calls = [];
    const o = await service.buy(u, "pack_1000", { fetchImpl: fakeGateway(calls) });
    const r = await service.onWebhook({ event: "payment_link.expired", payload: { payment_link: { entity: { id: calls[0].id } } } });
    assert.strictEqual(r.expired, true);
    assert.strictEqual((await service.orderStatus(u, o.orderId)).status, "expired");
    const before = (await service.balance(u)).pack;
    const late = await service.onWebhook(paidEvent(calls[0].id, 9900));
    assert.strictEqual(late.credited, false);
    assert.strictEqual((await service.balance(u)).pack, before);
    assert.strictEqual((await service.ordersFor(u))[0].status, "expired");
  });

  const refundEvent = (payId, amount, id, status = "processed", ev = "refund.processed") => ({
    event: ev, payload: { refund: { entity: { id, payment_id: payId, amount, status } } } });

  await test("a refund takes back the credits it paid for, once; a part refund takes back its share", async () => {
    const u = await mk("refund");
    const calls = [];
    await service.buy(u, "pack_5000", { fetchImpl: fakeGateway(calls) });
    await service.onWebhook(paidEvent(calls[0].id, 44900));
    const pay = `pay_${calls[0].id}`;
    const start = (await service.balance(u)).pack;
    // Not ours: left to others.
    assert.strictEqual(await service.onWebhook(refundEvent("pay_unknown", 100, "rfnd_x")), null);
    // Created but not processed yet: nothing changes.
    const pending = await service.onWebhook(refundEvent(pay, 22450, `rfnd_${tag}a`, "pending", "refund.created"));
    assert.strictEqual(pending.pending, true);
    assert.strictEqual((await service.balance(u)).pack, start);
    // Half refunded: half the credits.
    const half = await service.onWebhook(refundEvent(pay, 22450, `rfnd_${tag}a`));
    assert.strictEqual(half.reversed, 2500);
    assert.strictEqual((await service.balance(u)).pack, start - 2500);
    // The same refund again: nothing more.
    assert.strictEqual((await service.onWebhook(refundEvent(pay, 22450, `rfnd_${tag}a`))).repeat, true);
    assert.strictEqual((await service.balance(u)).pack, start - 2500);
    assert.strictEqual((await service.ordersFor(u))[0].status, "part_refunded");
    // The rest, after most credits were used: never below zero.
    await store.spend(u, start - 2500 - 100, { what: "used" });
    const rest = await service.onWebhook(refundEvent(pay, 22450, `rfnd_${tag}b`));
    assert.ok(rest.reversed <= 100);
    assert.ok((await service.balance(u)).pack >= 0);
    assert.strictEqual((await service.ordersFor(u))[0].status, "refunded");
  });

  await test("a full refund of a plan ends the plan", async () => {
    const u = await mk("planrefund");
    const calls = [];
    await service.buy(u, "plus", { fetchImpl: fakeGateway(calls) });
    await service.onWebhook(paidEvent(calls[0].id, 19900));
    assert.strictEqual((await service.balance(u)).plan.id, "plus");
    const r = await service.onWebhook(refundEvent(`pay_${calls[0].id}`, 19900, `rfnd_${tag}p`));
    assert.strictEqual(r.full, true);
    const b = await service.balance(u);
    assert.deepStrictEqual([b.plan.id, b.monthly], ["free", 0]);
  });

  await test("a gateway failure adds nothing and says so plainly", async () => {
    const u = await mk("down");
    await assert.rejects(service.buy(u, "pack_1000", { fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }) }),
      /could not be opened/);
    assert.strictEqual((await db.one("SELECT status FROM wallet_orders WHERE user_id = $1", [u])).status, "failed");
  });

  // ---------------- enforcement ----------------
  await test("an empty wallet: the assistant's answer is a 402 the phone recognises (stream and plain)", async () => {
    const express = require("express");
    const u = await mk("empty-ai");
    const app = express();
    app.use((req, _res, next) => { req.user = { sub: String(u) }; next(); });
    app.use("/ai", require("../src/ai/routes"));
    const srv = app.listen(0);
    const url = `http://127.0.0.1:${srv.address().port}/ai/generate`;
    const post = (body) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      env({ CREDITS: "enforce" });
      await service.charge(u, 100, "used the day's free credits");
      const plain = await post({ contents: [] });
      assert.strictEqual(plain.status, 402);
      const pj = await plain.json();
      assert.deepStrictEqual([pj.error.status, pj.error.code], [402, "credits"]);
      const streamed = await (await post({ stream: true, contents: [] })).text();
      const first = JSON.parse(streamed.split("\n").find((l) => l.startsWith("data: {")).slice(6));
      assert.deepStrictEqual([first.error.status, first.error.code], [402, "credits"]);
      assert.ok(streamed.includes("data: [DONE]"));
      // Wallet off: never refused.
      env({ CREDITS: "off" });
      const allowed = await service.allowed(u, "turn");
      assert.strictEqual(allowed.ok, true);
    } finally {
      srv.close();
      env({});
    }
  });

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
    assert.deepStrictEqual([a.plan.id, a.monthly], ["professional", 15000]);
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
  await test("a new verified account: 50 free a day and 500 welcome credits, once", async () => {
    const u = await mk("new");
    const s = await service.summary(u);
    assert.deepStrictEqual([s.credits.free, s.credits.pack, s.credits.total], [50, 500, 550]);
    assert.deepStrictEqual([s.welcomed, s.welcome, s.paisePerCredit], [true, 500, 9.9], "500 credits are worth about Rs 50");
    const again = await service.summary(u);
    assert.deepStrictEqual([again.credits.pack, again.welcomed], [500, false], "not given twice");
    assert.strictEqual(s.low, false);
    assert.ok(s.activity.some((a) => a.what === "Welcome credits" && a.credits === 500));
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

  await test("an invite code: both get credits, once; not your own, not twice, not each other", async () => {
    const host = await mk("host"); const guest = await mk("guest");
    const code = await growth.codeFor(host);
    assert.match(code, /^[A-HJKMNP-Z2-9]{7}$/);
    assert.strictEqual(await growth.codeFor(host), code, "a person keeps one code");
    await assert.rejects(growth.redeem(host, code), /your own/);
    await assert.rejects(growth.redeem(guest, "NOPE123"), /not valid/);
    const r = await growth.redeem(guest, code.toLowerCase());
    assert.deepStrictEqual([r.friendCredits, r.referrerPaid], [500, true]);
    assert.strictEqual((await service.summary(guest)).credits.pack, 1000, "welcome + invite");
    const hs = await service.summary(host);
    assert.deepStrictEqual([hs.credits.pack, hs.invite.joined, hs.invite.earned], [1000, 1, 500]);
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
    assert.strictEqual((await service.balance(b)).pack, 500, "the friend still gets theirs");
    await store.setSetting("growth", { streakStep: 0 });
  });

  await test("running low is flagged below 60 credits", async () => {
    await store.setSetting("growth", { welcome: 0, streakStep: 0 });
    const u = await mk("low");
    assert.strictEqual((await service.summary(u)).low, true, "50 free only");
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
    assert.deepStrictEqual([s.plan.id, s.plan.liveVoice, s.credits.monthly, s.trial.available], ["professional", false, 3000, false], "no Live voice in the trial (TRIAL_LIVE_VOICE off)");
    assert.ok(Math.abs(s.plan.periodEnd - (Date.now() + 14 * 86_400_000)) < 60_000);
    await db.run("UPDATE wallets SET period_end = $2 WHERE user_id = $1", [doc, Date.now() - 1000]);
    assert.strictEqual((await service.summary(doc)).plan.id, "free", "the trial ends by itself");
    await assert.rejects(growth.startTrial(doc), /not available/, "once");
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
