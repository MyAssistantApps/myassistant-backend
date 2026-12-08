/**
 * OFFERS & SAVINGS TESTS — `npm run test:offers`.
 *
 * Part 1 (always): sensitive topics are refused, days to a birthday, the
 * policy says what the feature does, sponsored listings move up at most two.
 *
 * Part 2 (only with DATABASE_URL, against a THROWAWAY database):
 * Personalised Offers is on by default and a turn-off is recorded and
 * honoured; interests are learned from what the user says and adds to the
 * shopping list, and a deleted one is never learned again; each offer opens
 * a search for its item; turning it off deletes them; a birthday soon
 * becomes a gift offer but a patient's never does; only personal offers are
 * shown; the briefing's one offer; and the HTTP routes.
 */
const hasDb = Boolean(process.env.DATABASE_URL);
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgres://test:test@localhost:5432/test";
process.env.JWT_SECRET = process.env.JWT_SECRET || "offers-test-secret-offers-test-secret-0001";
process.env.CASHBACK_SANDBOX = "on"; // network stores count as earning, without an account
process.env.DATA_DIR = require("fs").mkdtempSync(require("path").join(require("os").tmpdir(), "offers-test-"));

const assert = require("assert");
const express = require("express");

const store = require("../src/offers/store");
const engine = require("../src/offers/engine");
const learn = require("../src/offers/learn");
const merchants = require("../src/affiliate/merchants");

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

  await test("interests are read from what the user says", () => {
    const cases = [
      ["I want to buy running shoes under 3000", "fashion", "Running Shoes"],
      ["I'm looking for a 1.5 ton AC for my bedroom", "electronics", "1.5 Ton AC"],
      ["compare prices for an air fryer", "home", "Air Fryer"],
      ["planning a trip to Goa next month", "travel", "Goa"],
      ["I need a new laptop", "electronics", "Laptop"],
      ["suggest a good perfume for my husband", "beauty", "Perfume"],
    ];
    for (const [text, topic, detail] of cases) {
      assert.deepStrictEqual(learn.fromText(text), { topic, detail }, text);
    }
    for (const text of ["I want to sleep", "what's the weather", "I need medicines for diabetes",
      "book a cab", "I want to buy baby clothes", "remind me to call mom", "I need a loan"]) {
      assert.strictEqual(learn.fromText(text), null, text);
    }
  });

  await test("an affiliate link for the item itself is made for each store", () => {
    const myntra = merchants.BY_ID.get("myntra");
    assert.strictEqual(merchants.searchUrl(myntra, "running shoes"),
      "https://www.myntra.com/running-shoes?rawQuery=running%20shoes");
    // The tracking is added around exactly that search.
    const t = merchants.trackedUrl(myntra, merchants.searchUrl(myntra, "running shoes"));
    assert.match(t.url, /running/);
    assert.strictEqual(merchants.searchUrl(merchants.BY_ID.get("uber"), "anything"), null);
  });

  await test("the privacy policy describes Partner Offers, consent and what stores never get", async () => {
    const app = express();
    app.use("/legal", require("../src/routes/legal"));
    const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    try {
      const html = await (await fetch(`http://127.0.0.1:${server.address().port}/legal/privacy`)).text();
      assert.match(html, /Partner Offer/);
      assert.match(html, /Personalised Offers is on unless you turn it off/);
      assert.match(html, /An interest you delete is not learned again/);
      assert.match(html, /never receive your name, phone number, email or interests/);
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
  // No test ever makes a real picture: each made is counted here instead.
  const made = [];
  require("../src/offers/images")._setGenerate(async (prompt) => {
    made.push(prompt);
    return { buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) };
  });
  const db = require("../src/db");
  await db.init();
  await store.migrate();
  const tag = String(Date.now()).slice(-7);
  let seq = 10;
  const mkUser = async (name) => Number((await db.one(
    `INSERT INTO users (email, name, phone_number, phone_verified_at, persona, profession, created_at)
     VALUES ($1,$2,$3,$4,'personal','',$4) RETURNING id`,
    [`of-${tag}-${name}@example.test`, name, `+9197${tag}${String(seq++).padStart(2, "0")}`, Date.now()])).id);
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
  await db.run("UPDATE users SET gender = 'female' WHERE id = $1", [a]);

  await test("Personalised Offers is on by default", async () => {
    const c = await store.consent(a);
    assert.strictEqual(c.personal, true);
    assert.strictEqual(c.byDefault, true);
    assert.strictEqual(await store.allowed(a), true);
  });

  await test("nothing known yet: fashion for the user's gender fills the row, in a new order each day", async () => {
    const z = await mkUser("zero");
    await db.run("UPDATE users SET gender = 'female' WHERE id = $1", [z]);
    const now = Date.UTC(2026, 11, 8, 6, 0);
    const dayNo = Math.floor((now + 330 * 60_000) / 86_400_000);
    let r = await engine.forUser(z, { now });
    assert.strictEqual(r.offers.length, engine.MIN_CARDS);
    assert.deepStrictEqual(r.offers.map((o) => o.title),
      engine.startersFor("f", dayNo).slice(0, engine.MIN_CARDS).map((i) => i.t));
    assert.ok(r.offers.every((o) => o.label === "Partner Offer" && o.target.startsWith("https://")), "each opens a tracked search");
    assert.ok(new Set(r.offers.map((o) => o.topic)).size >= 3, "clothes, shoes, beauty and gadgets, not only dresses");
    // Tomorrow the row starts elsewhere.
    const next = await engine.forUser(z, { now: now + 86_400_000 });
    assert.notStrictEqual(next.offers[0].title, r.offers[0].title, "rotates daily");
    // Each card offers several partner stores, each a search for the item.
    // A day on which the women's picks start at Handbags.
    const idx = engine.STARTER_ITEMS.filter((i) => i.g === "f").findIndex((i) => i.t === "Handbags");
    r = await engine.forUser(z, { now: (idx + 16 * 1300) * 86_400_000 });
    const handbags = r.offers.find((o) => o.title === "Handbags");
    assert.ok(handbags, "handbags in the row");
    assert.ok(handbags.stores.length >= 3, "several stores to choose from");
    assert.ok(handbags.stores.every((x) => x.target.startsWith("https://") && x.name), "each opens a search");
    assert.ok(handbags.stores.some((x) => x.id === "ajio") && handbags.stores.some((x) => x.id === "flipkart"));
    assert.strictEqual(new Set(handbags.stores.map((x) => x.id)).size, handbags.stores.length, "no store twice");
    assert.strictEqual(handbags.query, "handbags for women");
    // Their own interests come first and push the fashion picks out.
    await db.run("UPDATE users SET gender = 'male' WHERE id = $1", [z]);
    const before = (await engine.forUser(z, { now })).offers;
    await store.addInterest(z, { topic: "electronics", detail: "Laptop" });
    r = await engine.forUser(z, { now });
    assert.strictEqual(r.offers[0].title, "Laptop");
    assert.strictEqual(r.offers.length, engine.MIN_CARDS);
    assert.ok(!r.offers.some((o) => o.key === before[before.length - 1].key), "the last pick made room");
  });

  await test("every starter is tagged men's, women's or for anyone, and each list is rich", () => {
    assert.ok(engine.STARTER_ITEMS.every((i) => ["m", "f", "u"].includes(i.g)));
    const gender = require("../src/offers/gender");
    for (const i of engine.STARTER_ITEMS) {
      // The words and the photo say the same thing as the tag.
      if (i.g !== "u") {
        assert.strictEqual(gender.ofText(i.w), i.g, `${i.t}: ${i.w}`);
        assert.strictEqual(gender.ofText(i.p), i.g, `${i.t}: ${i.p}`);
      } else {
        assert.strictEqual(gender.ofText(`${i.w} ${i.p}`), "u", `${i.t} is for anyone`);
      }
    }
    assert.ok(engine.startersFor("m").length >= 20 && engine.startersFor("f").length >= 20);
  });

  await test("a man never sees a women's pick, a woman never a men's, on any path; unset sees only unisex", async () => {
    const gender = require("../src/offers/gender");
    const images = require("../src/offers/images");
    const tools = new Map();
    require("../src/offers/tools").registerOfferTools({ register: (t) => tools.set(t.name, t) });
    const womens = /\b(women|woman|ladies|dress|dresses|heels?|sarees?|kurtis?|handbags?|makeup|earrings?|lipsticks?)\b/i;
    const mens = /\b(men|man's|men's|beard|trimmers?|kurtas?)\b/i;
    const check = async (uid, who, bad, label) => {
      for (const consentOn of [true, false]) {
        await store.setConsent(uid, consentOn);
        if (consentOn) {
          // Interests of every kind, the other gender's included.
          for (const [topic, detail] of [["fashion", "Heels"], ["beauty", "Makeup Kit"], ["beauty", "Beard Trimmer"],
            ["fashion", "Kurtas"], ["fashion", "Running Shoes"], ["home", "Air Fryer"]]) {
            await store.addInterest(uid, { topic, detail }).catch(() => {});
          }
        }
        await images._idle();
        made.length = 0;
        const { offers } = await engine.forUser(uid, { limit: 30 });
        await images._idle();
        const tool = await tools.get("my_offers").execute({}, { userId: uid });
        const daily = await engine.dailyOffer(uid);
        const all = [...offers, ...((tool.data && tool.data.offers) || []), ...(daily ? [daily] : [])];
        assert.ok(all.length >= engine.MIN_CARDS - 1, `${label}: a full row`);
        for (const o of all.filter((x) => !x.action && !x.key.startsWith("store:"))) {
          const text = `${o.title} ${o.query} ${o.stores.map((x) => x.target).join(" ")}`;
          assert.ok(gender.fits(who, o.gender), `${label} (consent ${consentOn}): ${o.title} is tagged ${o.gender}`);
          assert.ok(!bad.test(text), `${label} (consent ${consentOn}): ${o.title} / ${o.query}`);
        }
        for (const prompt of made) assert.ok(!bad.test(prompt), `${label}: photo "${prompt}"`);
        if (who === "u") {
          assert.ok(offers.every((o) => o.action || o.gender === "u"), "unset: unisex only");
          assert.strictEqual(offers.filter((o) => o.action === "set_gender").length, 1, "unset: one card asks for it");
        } else {
          assert.ok(!offers.some((o) => o.action), `${label}: no question once it is set`);
          assert.ok(offers.some((o) => o.gender === who), `${label}: picks for them, not only unisex`);
        }
      }
    };
    const m = await mkUser("man");
    await db.run("UPDATE users SET gender = 'male' WHERE id = $1", [m]);
    await check(m, "m", womens, "male");
    const f = await mkUser("woman");
    await db.run("UPDATE users SET gender = 'female' WHERE id = $1", [f]);
    await check(f, "f", mens, "female");
    const u = await mkUser("unset");
    await check(u, "u", new RegExp(`${womens.source}|${mens.source}`, "i"), "unset");
    const o = await mkUser("other");
    await db.run("UPDATE users SET gender = 'other' WHERE id = $1", [o]);
    await check(o, "u", new RegExp(`${womens.source}|${mens.source}`, "i"), "other");
    // A man's running shoes are searched and pictured as men's.
    await store.setConsent(m, true);
    await store.addInterest(m, { topic: "fashion", detail: "Running Shoes" }).catch(() => {});
    const shoes = (await engine.forUser(m, { limit: 30 })).offers.find((x) => x.title === "Running Shoes");
    assert.strictEqual(shoes.query, "running shoes for men");
    assert.strictEqual(shoes.gender, "m");
  });

  await test("photos: men's and women's pictures have keys of their own and say who they are for", () => {
    const images = require("../src/offers/images");
    const k = (g) => images.keyOf("a pair of sneakers", "fashion", g);
    assert.strictEqual(new Set([k("m"), k("f"), k("u")]).size, 3);
    assert.strictEqual(k("u"), images.keyOf("a pair of sneakers", "fashion"), "unisex keeps its picture");
    assert.match(images.promptFor("sneakers", "fashion", "m"), /men's product/);
    assert.doesNotMatch(images.promptFor("sneakers", "fashion", "m"), /women's product/);
    assert.match(images.promptFor("sneakers", "fashion", "f"), /women's product/);
  });

  await test("turned off: nothing is learned or shown, and the choice is recorded", async () => {
    const o = await mkUser("offuser");
    await store.setConsent(o, false, { source: "offers_screen", appBuild: 260 });
    assert.strictEqual(await store.allowed(o), false);
    assert.strictEqual(await learn.fromTurn(o, "I want to buy running shoes"), null);
    await assert.rejects(store.addInterest(o, { topic: "fashion", detail: "sarees" }), store.InterestError);
    await person(o, "Ravi", "other", ...inDays(2));
    await db.run("UPDATE users SET gender = 'female' WHERE id = $1", [o]);
    const offOffers = (await engine.forUser(o)).offers;
    assert.ok(offOffers.every((x) => !x.personal && x.key.startsWith("starter:")),
      "off: no birthdays, no interests");
    assert.ok(offOffers.every((x) => x.gender !== "m"), "the profile's gender still applies: it is not an interest");
    assert.strictEqual(await engine.dailyOffer(o), null);
    const ev = await db.one(`SELECT * FROM consent_events WHERE user_id = $1 AND kind = 'personal_offers' ORDER BY id DESC`, [o]);
    assert.strictEqual(Number(ev.value), 0);
    assert.strictEqual(Number(ev.app_build), 260);
  });

  await test("turning it back on is recorded with the notice version", async () => {
    await person(a, "Ravi", "other", ...inDays(2));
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
    assert.strictEqual(gift.title, "A Gift for Ravi");
    assert.strictEqual(gift.reason, "Birthday in 2 days");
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
    const o = r.offers.find((x) => x.key === `interest:${i.id}`);
    assert.ok(o, "a fashion offer");
    assert.strictEqual(o.merchant.category, "Fashion");
    assert.strictEqual(o.title, "Sarees");
    assert.ok(o.target.includes("sarees") || o.target.includes("Sarees"), o.target);
    assert.ok(r.offers.every((x) => x.label === "Partner Offer"));
    const firstStarter = r.offers.findIndex((x) => x.key.startsWith("starter:"));
    assert.ok(r.offers.slice(0, firstStarter).every((x) => x.personal), "the user's own come first");
  });

  await test("learned automatically from the assistant and the shopping list, newest first", async () => {
    const u = await mkUser("learner");
    const got = await learn.fromTurn(u, "I want to buy running shoes under 3000");
    assert.strictEqual(got.source, "auto");
    await learn.fromItems(u, [{ name: "Bluetooth speaker", category: "electronics_accessories" },
      { name: "Milk", category: "dairy_eggs" }]);
    const list = await store.interests(u);
    assert.deepStrictEqual(list.map((x) => x.detail), ["Bluetooth Speaker", "Running Shoes"]);
    const offers = (await engine.forUser(u)).offers;
    assert.strictEqual(offers[0].title, "Bluetooth Speaker");
    assert.strictEqual(offers[1].reason, "You mentioned this");
    assert.ok(offers.filter((x) => !x.action).every((x) => x.target.startsWith("https://")), "each opens a search for its item");
  });

  await test("each card gets a photo of its item: made once in the background, shared, served without sign-in", async () => {
    const images = require("../src/offers/images");
    await images._idle();
    made.length = 0;
    const u = await mkUser("photo");
    await learn.fromTurn(u, "I want to buy a 1.5 ton AC");
    await images._idle();
    const ac = () => made.filter((p) => /1\.5 ton ac/.test(p)).length;
    assert.strictEqual(ac(), 1);
    assert.match(made[0], /product photograph of 1\.5 ton ac, the product alone/);
    assert.match(made[0], /no people/);
    const o = (await engine.forUser(u)).offers[0];
    assert.match(o.image, /^\/offer-img\/[a-f0-9]{24}\.jpg$/, "the address is a hash, nothing readable");
    // A second user wanting the same thing reuses it.
    const v = await mkUser("photo2");
    await learn.fromTurn(v, "I'm looking for a 1.5 ton AC");
    await images._idle();
    assert.strictEqual(ac(), 1, "made once for everyone");
    assert.strictEqual((await engine.forUser(v)).offers[0].image, o.image);

    const app = express();
    app.use("/offer-img", images.router());
    const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      const r = await fetch(base + o.image);
      assert.strictEqual(r.status, 200);
      assert.match(r.headers.get("content-type"), /jpeg/);
      assert.strictEqual((await fetch(base + "/offer-img/..%2F..%2Fetc%2Fpasswd")).status, 404);
    } finally {
      server.close();
    }
  });

  await test("GET /go/<store>?q= opens a tracked search for those words; anything else stays on the store", async () => {
    const app = express();
    app.use("/go", (req, _res, next) => { req.user = { sub: "" }; next(); }, require("../src/routes/go"));
    const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    try {
      const base = `http://127.0.0.1:${server.address().port}/go`;
      let j = await (await fetch(`${base}/flipkart?q=${encodeURIComponent("smart tv")}`)).json();
      assert.match(j.url, /flipkart\.com\/search\?q=smart%20tv/);
      j = await (await fetch(`${base}/flipkart?url=${encodeURIComponent("https://evil.example/x")}`)).json();
      assert.match(j.url, /^https:\/\/www\.flipkart\.com\/$/);
    } finally {
      server.close();
    }
  });

  await test("an interest the user deletes is never learned again", async () => {
    const u = await mkUser("deleter");
    const i = await learn.fromTurn(u, "I'm looking for a gaming laptop");
    assert.ok(await store.removeInterest(u, i.id));
    assert.strictEqual(await learn.fromTurn(u, "I'm looking for a gaming laptop"), null);
    assert.deepStrictEqual(await store.interests(u), []);
    // Unless they add it back themselves.
    await store.addInterest(u, { topic: "electronics", detail: "Gaming Laptop" });
    assert.strictEqual((await store.interests(u)).length, 1);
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
      assert.strictEqual(r.j.consent.personal, true);
      assert.strictEqual(r.j.consent.byDefault, true);
      assert.strictEqual(r.j.notice.version, store.NOTICE_VERSION);
      assert.strictEqual(r.j.guide, undefined, "no guide: personal things only");
      assert.strictEqual(r.j.offers.length, engine.MIN_CARDS, "fashion picks from the first open");
      r = await call("PUT", "/consent", { on: true, noticeVersion: "old" });
      assert.strictEqual(r.status, 400);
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
      r = await call("PUT", "/consent", { on: false, noticeVersion: store.NOTICE_VERSION });
      assert.strictEqual(r.j.personal, false);
      r = await call("GET", "/");
      assert.strictEqual(r.j.consent.byDefault, false);
      assert.deepStrictEqual(r.j.interests, []);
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
