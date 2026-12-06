/**
 * OFFERS & SAVINGS TESTS — `npm run test:offers`.
 *
 * Part 1 (always): sensitive topics are refused, days to a birthday, the
 * policy says what the feature does, sponsored listings move up at most two.
 *
 * Part 2 (only with DATABASE_URL, against a THROWAWAY database): consent is
 * off until given and recorded as proof; interests need consent; turning it
 * off deletes them; offers without consent use nothing personal; a
 * birthday soon becomes a gift offer but a patient's never does; every
 * offer is labelled; the briefing's one offer; and the HTTP routes.
 */
const hasDb = Boolean(process.env.DATABASE_URL);
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgres://test:test@localhost:5432/test";
process.env.JWT_SECRET = process.env.JWT_SECRET || "offers-test-secret-offers-test-secret-0001";
process.env.CASHBACK_SANDBOX = "on"; // network stores count as earning, without an account

const assert = require("assert");
const express = require("express");

const store = require("../src/offers/store");
const engine = require("../src/offers/engine");
const { guide } = require("../src/offers/guide");

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    console.error(`  FAIL ${name}\n       ${e.stack || e.message}`);
    process.exitCode = 1;
  }
}

(async () => {
  console.log("\noffers — the decisions");

  await test("health, religion, money and children are never used for offers", () => {
    for (const t of ["diabetes strips", "temple visits", "home loan", "baby clothes", "Medicines", "mental health"]) {
      assert.ok(store.sensitive(t), t);
    }
    for (const t of ["running shoes", "Goa trips", "sarees", "gaming laptop"]) assert.ok(!store.sensitive(t), t);
  });

  await test("days to the next birthday, in the user's own day, across the year end", () => {
    const now = Date.UTC(2026, 11, 30, 20, 0); // 31 Dec 01:30 in India
    assert.strictEqual(engine.daysUntil(12, 31, now, 330), 0);
    assert.strictEqual(engine.daysUntil(1, 2, now, 330), 2);
    assert.strictEqual(engine.daysUntil(12, 30, now, 330), 364);
  });

  await test("the guide lists every way to save, and each item can be opened", () => {
    const g = guide({ cashbackOn: true, walletOn: true });
    const ids = g.map((x) => x.id);
    for (const id of ["cashback", "price_compare", "gifts", "trips", "bills", "daily_deal", "local", "invite"]) {
      assert.ok(ids.includes(id), id);
    }
    for (const x of g) {
      assert.ok(x.title && x.body, x.id);
      assert.ok(["screen", "ask"].includes(x.action.kind), x.id);
    }
    assert.match(guide({ cashbackOn: false }).find((x) => x.id === "cashback").body, /being set up/);
  });

  await test("the privacy policy describes Partner Offers, consent and what stores never get", async () => {
    const app = express();
    app.use("/legal", require("../src/routes/legal"));
    const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    try {
      const html = await (await fetch(`http://127.0.0.1:${server.address().port}/legal/privacy`)).text();
      assert.match(html, /Partner Offer/);
      assert.match(html, /Personalised Offers is off until you turn it on/);
      assert.match(html, /never receive your name, phone number, email or interests/);
      assert.match(html, /What We Know About You/);
      assert.doesNotMatch(html, /We do not show advertising/);
      assert.match(html, /Sponsored/);
    } finally {
      server.close();
    }
  });

  if (!hasDb) {
    console.log(`\n${passed} passed (database part skipped: set DATABASE_URL to a throwaway database)`);
    return;
  }

  console.log("\noffers — with a database");
  const db = require("../src/db");
  await db.init();
  await store.migrate();
  const tag = String(Date.now()).slice(-7);
  const mkUser = async (name) => Number((await db.one(
    `INSERT INTO users (email, name, phone_number, phone_verified_at, persona, profession, created_at)
     VALUES ($1,$2,$3,$4,'personal','',$4) RETURNING id`,
    [`of-${tag}-${name}@example.test`, name, `+9197${tag}${String(Math.floor(Math.random() * 90) + 10)}`, Date.now()])).id);
  const person = async (uid, name, kind, month, day) => {
    const c = await db.one(
      `INSERT INTO clients (user_id, name, kind, created_at, updated_at) VALUES ($1,$2,$3,$4,$4) RETURNING id`,
      [uid, name, kind, Date.now()]);
    await db.run(`INSERT INTO person_dates (user_id, person_id, label, month, day, created_at) VALUES ($1,$2,'birthday',$3,$4,$5)`,
      [uid, c.id, month, day, Date.now()]);
  };
  const inDays = (n) => {
    const d = new Date(Date.now() + 330 * 60_000 + n * 86_400_000);
    return [d.getUTCMonth() + 1, d.getUTCDate()];
  };

  const a = await mkUser("asha");

  await test("consent is off until the user says yes", async () => {
    assert.strictEqual((await store.consent(a)).personal, null);
    assert.strictEqual(await store.allowed(a), false);
  });

  await test("an interest cannot be saved without consent", async () => {
    await assert.rejects(store.addInterest(a, { topic: "fashion", detail: "sarees" }), store.InterestError);
  });

  await test("without consent, offers use nothing about the person, and every one is a Partner Offer", async () => {
    await person(a, "Ravi", "other", ...inDays(2));
    const r = await engine.forUser(a);
    assert.strictEqual(r.personal, false);
    assert.ok(r.offers.length > 0);
    for (const o of r.offers) {
      assert.strictEqual(o.label, "Partner Offer");
      assert.strictEqual(o.personal, false);
      assert.ok(!["Medicines", "Insurance"].includes(o.merchant.category), o.merchant.id);
    }
    assert.strictEqual(await engine.dailyOffer(a), null);
  });

  await test("turning it on is recorded with the notice version as proof", async () => {
    await store.setConsent(a, true, { source: "offers_screen", appBuild: 260 });
    assert.strictEqual(await store.allowed(a), true);
    const ev = await db.one(`SELECT * FROM consent_events WHERE user_id = $1 AND kind = 'personal_offers' ORDER BY id DESC`, [a]);
    assert.strictEqual(Number(ev.value), 1);
    assert.strictEqual(ev.notice_version, store.NOTICE_VERSION);
    assert.strictEqual(Number(ev.app_build), 260);
  });

  await test("a birthday soon becomes a gift offer with the reason shown", async () => {
    const r = await engine.forUser(a);
    const gift = r.offers.find((o) => o.key.startsWith("date:"));
    assert.ok(gift, "a gift offer");
    assert.match(gift.reason, /Ravi's birthday is in 2 days/);
    assert.ok(["fnp", "igp"].includes(gift.merchant.id));
    assert.strictEqual(gift.label, "Partner Offer");
    const daily = await engine.dailyOffer(a);
    assert.strictEqual(daily.key, gift.key, "a birthday soon wins the briefing slot");
  });

  await test("a patient's or client's birthday is never used for offers", async () => {
    const d = await mkUser("doctor");
    await store.setConsent(d, true);
    await person(d, "Patient Meena", "patient", ...inDays(1));
    await person(d, "Client Arun", "client", ...inDays(1));
    const r = await engine.forUser(d);
    assert.ok(!r.offers.some((o) => /Meena|Arun/.test(o.title + o.reason)));
  });

  await test("interests: saved, repeated once, sensitive refused, matched to a store of that kind", async () => {
    const i = await store.addInterest(a, { topic: "fashion", detail: "Sarees" });
    const again = await store.addInterest(a, { topic: "fashion", detail: "sarees" });
    assert.strictEqual(again.id, i.id);
    await assert.rejects(store.addInterest(a, { topic: "fashion", detail: "maternity wear for pregnancy" }), store.InterestError);
    await assert.rejects(store.addInterest(a, { topic: "medicines" }), store.InterestError);
    const r = await engine.forUser(a);
    const o = r.offers.find((x) => x.key.startsWith("interest:fashion:"));
    assert.ok(o, "a fashion offer");
    assert.strictEqual(o.merchant.category, "Fashion");
    assert.match(o.reason, /Sarees/);
  });

  await test("the briefing carries one offer and says it is a partner offer", async () => {
    const { buildBrief, speakBrief } = require("../src/services/brief");
    const b = await buildBrief(a, { tzOffsetMin: 330 });
    assert.ok(b.offer && b.offer.label === "Partner Offer");
    assert.match(speakBrief(b), /Partner offer: /);
  });

  await test("turning it off deletes every interest straight away", async () => {
    const out = await store.setConsent(a, false);
    assert.ok(out.removed >= 1);
    assert.deepStrictEqual(await store.interests(a), []);
    assert.strictEqual(await engine.dailyOffer(a), null);
  });

  await test("over HTTP: consent, interests and deleting them", async () => {
    const app = express();
    app.use(express.json());
    app.use("/offers", (req, _res, next) => { req.user = { sub: String(req.get("x-test-user") || "") }; next(); },
      require("../src/offers/routes"));
    const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}/offers`;
    const u = await mkUser("http");
    const call = (method, path, body) => fetch(base + path, {
      method, headers: { "content-type": "application/json", "x-test-user": String(u) },
      body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, j: await r.json() }));
    try {
      let r = await call("GET", "/");
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.j.consent.personal, null);
      assert.strictEqual(r.j.notice.version, store.NOTICE_VERSION);
      assert.ok(r.j.guide.length >= 8 && r.j.offers.length > 0 && r.j.topics.length > 5);
      r = await call("POST", "/interests", { topic: "travel", detail: "Goa" });
      assert.strictEqual(r.status, 409, "no interest before consent");
      r = await call("PUT", "/consent", { on: true, noticeVersion: "old" });
      assert.strictEqual(r.status, 400);
      r = await call("PUT", "/consent", { on: true, noticeVersion: store.NOTICE_VERSION });
      assert.strictEqual(r.j.personal, true);
      r = await call("POST", "/interests", { topic: "travel", detail: "Goa" });
      assert.strictEqual(r.status, 200);
      const id = r.j.interest.id;
      r = await call("GET", "/interests");
      assert.strictEqual(r.j.interests.length, 1);
      assert.strictEqual(r.j.interests[0].source, "you");
      r = await call("DELETE", `/interests/${id}`);
      assert.strictEqual(r.status, 200);
      r = await call("DELETE", `/interests/${id}`);
      assert.strictEqual(r.status, 404);
      const other = await fetch(base + "/interests", { headers: { "x-test-user": "" } });
      assert.strictEqual(other.status, 401);
    } finally {
      server.close();
    }
  });

  await test("sponsored listings: at most two move to the top, and the card says Sponsored", async () => {
    const listings = require("../src/listings/store");
    await listings.migrate();
    const base = { lat: 12.9716, lng: 77.5946 };
    const slugs = [];
    for (let i = 0; i < 4; i++) {
      const uid = await mkUser(`biz${i}`);
      const slug = `of-${tag}-biz${i}`;
      slugs.push(slug);
      await db.run(
        `INSERT INTO pro_listings (user_id, persona, slug, display_name, lat, lng, published, created_at, updated_at)
         VALUES ($1,'business',$2,$3,$4,$5,1,$6,$6)`,
        [uid, slug, `Shop ${i} ${tag}`, base.lat + i * 0.001, base.lng, Date.now()]);
    }
    for (const s of slugs.slice(1)) await listings.setSponsored(s, 7); // 3 sponsored, farther away
    const r = await listings.searchNear({ ...base, radiusKm: 5, persona: "business", terms: [tag] });
    assert.deepStrictEqual(r.slice(0, 2).map((x) => x.slug), [slugs[1], slugs[2]]);
    assert.ok(r[0].sponsored && r[1].sponsored);
    assert.strictEqual(r[2].slug, slugs[0]);
    assert.strictEqual(r.length, 4, "nobody is dropped or repeated");
    assert.ok((await listings.listSponsored()).some((x) => x.slug === slugs[1]));
    await listings.setSponsored(slugs[1], 0);
    const after = await listings.searchNear({ ...base, radiusKm: 5, persona: "business", terms: [tag] });
    assert.strictEqual(after.find((x) => x.slug === slugs[1]).sponsored, false);
  });

  await test("account deletion and export cover the offer tables", () => {
    const src = require("fs").readFileSync(require("path").join(__dirname, "../src/routes/privacy.js"), "utf8");
    assert.match(src, /\["offer_prefs", "user_id"\]/);
    assert.match(src, /\["offer_interests", "user_id"\]/);
  });

  console.log(`\n${passed} passed`);
  await db.pool?.end?.().catch(() => {});
  process.exit(process.exitCode || 0);
})();
