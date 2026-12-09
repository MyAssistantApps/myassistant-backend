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
const routesMod = require("../src/offers/routes");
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
    // Tracked (the sandbox stands in for a network): the store's own
    // address only; the search never rides on a tracked link.
    const t = merchants.trackedUrl(myntra, merchants.searchUrl(myntra, "running shoes"));
    assert.deepStrictEqual([t.tracked, t.url, t.landing], [true, "https://www.myntra.com/", "home"]);
    // Untracked: the store opens on the search.
    const saved = process.env.CASHBACK_SANDBOX;
    delete process.env.CASHBACK_SANDBOX;
    try {
      const plain = merchants.trackedUrl(myntra, merchants.searchUrl(myntra, "running shoes"));
      assert.deepStrictEqual([plain.tracked, plain.url], [false, "https://www.myntra.com/running-shoes?rawQuery=running%20shoes"]);
    } finally {
      process.env.CASHBACK_SANDBOX = saved;
    }
    assert.strictEqual(merchants.searchUrl(merchants.BY_ID.get("uber"), "anything"), null);
  });

  await test("the privacy policy describes Partner Offers, consent and what stores never get", async () => {
    const app = express();
    app.use("/legal", require("../src/routes/legal"));
    const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    try {
      const html = await (await fetch(`http://127.0.0.1:${server.address().port}/legal/privacy`)).text();
      assert.match(html, /Partner Offer/);
      assert.match(html, /Personalised Offers is off until you turn it on/);
      assert.doesNotMatch(html, /on unless you turn it off/);
      assert.match(html, /An interest you delete is not learned again/);
      // Exactly what a network is handed, and what it is not.
      assert.match(html, /the network receives the store's address and an anonymous click reference/);
      assert.match(html, /not your name, phone number, email, interests or what you were looking for/);
      assert.match(html, /medicine, health and insurance partners are never opened on a search through a network/);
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

  // Review, 2026-12-08 (DPDP Act): what a person says to the assistant is
  // used for offers only after they say yes.
  await test("Personalised Offers is OFF until the person turns it on; one tap on Home turns it on", async () => {
    const fresh = await mkUser("fresh");
    await db.run("UPDATE users SET gender = 'female' WHERE id = $1", [fresh]);
    const c = await store.consent(fresh);
    assert.deepStrictEqual([c.personal, c.byDefault], [false, true]);
    assert.strictEqual(await store.allowed(fresh), false);
    // Nothing is learnt, and nothing they say is used.
    await assert.rejects(store.addInterest(fresh, { topic: "fashion", detail: "running shoes", source: "auto" }), /Turn on Personalised Offers/);
    assert.strictEqual(await engine.dailyOffer(fresh), null);
    let r = await engine.forUser(fresh);
    assert.strictEqual(r.personal, false);
    assert.ok(r.offers.every((o) => !o.personal), "only the gender picks");
    // The card that asks, first in the row.
    const ask = r.offers[0];
    assert.deepStrictEqual([ask.action, ask.key, ask.merchant], ["opt_in", "consent:personal", null]);
    assert.match(ask.body, /Turn on Personalised Offers/);
    // One tap (source for_you): on, and recorded with the notice they saw.
    await store.setConsent(fresh, true, { source: "for_you", noticeVersion: store.NOTICE_VERSION, appBuild: 266 });
    const ev = await db.one("SELECT value, source, notice_version FROM consent_events WHERE user_id = $1 ORDER BY id DESC LIMIT 1", [fresh]);
    assert.deepStrictEqual([Number(ev.value), ev.source, ev.notice_version], [1, "for_you", "offers-v3"]);
    r = await engine.forUser(fresh);
    assert.strictEqual(r.personal, true);
    assert.ok(!r.offers.some((o) => o.action === "opt_in"), "not asked again");
    // Turned off: not asked again either (they decided).
    await store.setConsent(fresh, false, { source: "offers_screen" });
    r = await engine.forUser(fresh);
    assert.ok(!r.offers.some((o) => o.action === "opt_in"));
    assert.strictEqual(routesMod.NOTICE.version, "offers-v3");
    assert.match(routesMod.NOTICE.body, /^Personalised Offers is off until you turn it on\./);
    assert.match(routesMod.NOTICE.body, /the network receives the store's address and an anonymous click reference, and nothing else/);
  });

  await test("an account that had interests under the earlier on-by-default rule keeps it on; one with none starts off", async () => {
    const had = await mkUser("had");
    const none = await mkUser("none");
    await db.run("INSERT INTO offer_interests (user_id, topic, detail, source, created_at) VALUES ($1,'fashion','kurta','auto',$2)", [had, Date.now()]);
    await db.run("DELETE FROM offer_prefs WHERE user_id = 0");
    await store._keepEarlierDefault();
    const c = await store.consent(had);
    assert.deepStrictEqual([c.personal, c.byDefault], [true, false]);
    assert.strictEqual((await db.one("SELECT source FROM offer_prefs WHERE user_id = $1", [had])).source, "default-before-v3");
    assert.strictEqual((await db.one("SELECT COUNT(*)::int AS n FROM consent_events WHERE user_id = $1", [had])).n, 0, "no consent is invented");
    assert.strictEqual((await store.consent(none)).personal, false);
    // Once only: a later account with interests is not swept up.
    const later = await mkUser("later");
    await db.run("INSERT INTO offer_interests (user_id, topic, detail, source, created_at) VALUES ($1,'fashion','saree','auto',$2)", [later, Date.now()]);
    await store._keepEarlierDefault();
    assert.strictEqual((await store.consent(later)).personal, false);
    await db.run("DELETE FROM offer_interests WHERE user_id = $1", [later]);
  });

  // Asha says yes: the rest of this suite is about what happens then.
  await test("Asha turns Personalised Offers on", async () => {
    await store.setConsent(a, true, { source: "offers_screen" });
    assert.strictEqual(await store.allowed(a), true);
  });

  // Review, 2026-12-08: "kurta" was on the men's list, so a woman's kurta was
  // hidden; "lady" was on the women's, so "lady finger" was hidden from men.
  await test("who an item is for: said outright, or made for one and not the other; never a word that only looks like it", () => {
    const gender = require("../src/offers/gender");
    const cases = {
      u: ["kurta", "lady finger", "ladies finger 1 kg", "ladyfinger", "male to female hdmi adapter", "hair trimmer", "hair ties",
        "dress shoes", "potato wedges", "clutch plate", "running shoes", "his and hers towels", "manual juicer", "air fryer", "formal shirt"],
      f: ["women's kurta", "kurta for women", "kurti", "ladies watch", "heels", "party dress", "clutch bag", "gift for her", "saree", "girl's frock"],
      m: ["men's kurta", "mens kurta", "kurta for men", "beard trimmer", "necktie", "sherwani", "gift for my husband", "gents wallet", "boys school shoes"],
    };
    for (const [want, list] of Object.entries(cases)) {
      for (const words of list) assert.strictEqual(gender.ofText(words), want, words);
    }
    // A kurta is shown to whoever wants one, searched for them.
    assert.deepStrictEqual(gender.forUser("kurta", "fashion", "f"), { g: "f", words: "kurta for women" });
    assert.deepStrictEqual(gender.forUser("kurta", "fashion", "m"), { g: "m", words: "kurta for men" });
    // Okra is shown to a man and is not given "for men".
    assert.deepStrictEqual(gender.forUser("lady finger", "groceries", "m"), { g: "u", words: "lady finger" });
    assert.strictEqual(gender.fits("m", gender.forUser("lady finger", "groceries", "m").g), true);
    assert.strictEqual(gender.fits("f", gender.forUser("kurta", "fashion", "f").g), true);
  });

  await test("nothing known yet: fashion for the user's gender fills the row, in a new order each day", async () => {
    const z = await mkUser("zero"); await store.setConsent(z, true, { source: "offers_screen" });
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
    // A kurta is not a men's word: a woman who wants one sees "kurtas for women".
    const mens = /\b(men|man's|men's|beard|sherwanis?)\b/i;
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
        // Her own kurta interest is not hidden from her (review, 2026-12-08).
        if (consentOn && who !== "u") {
          const kurta = offers.find((o) => /^kurtas$/i.test(o.title) && o.personal);
          assert.ok(kurta, `${label}: the kurta they asked for is shown`);
          assert.strictEqual(kurta.query, `kurtas for ${who === "m" ? "men" : "women"}`);
        }
        if (who === "u") {
          assert.ok(offers.every((o) => o.action || o.gender === "u"), "unset: unisex only");
          assert.strictEqual(offers.filter((o) => o.action === "set_gender").length, 1, "unset: one card asks for it");
        } else {
          assert.ok(!offers.some((o) => o.action), `${label}: no question once it is set`);
          assert.ok(offers.some((o) => o.gender === who), `${label}: picks for them, not only unisex`);
        }
      }
    };
    const m = await mkUser("man"); await store.setConsent(m, true, { source: "offers_screen" });
    await db.run("UPDATE users SET gender = 'male' WHERE id = $1", [m]);
    await check(m, "m", womens, "male");
    const f = await mkUser("woman"); await store.setConsent(f, true, { source: "offers_screen" });
    await db.run("UPDATE users SET gender = 'female' WHERE id = $1", [f]);
    await check(f, "f", mens, "female");
    const u = await mkUser("unset"); await store.setConsent(u, true, { source: "offers_screen" });
    await check(u, "u", new RegExp(`${womens.source}|${mens.source}`, "i"), "unset");
    const o = await mkUser("other"); await store.setConsent(o, true, { source: "offers_screen" });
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
    const d = await mkUser("doctor"); await store.setConsent(d, true, { source: "offers_screen" });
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
    const u = await mkUser("learner"); await store.setConsent(u, true, { source: "offers_screen" });
    const got = await learn.fromTurn(u, "I want to buy running shoes under 3000");
    assert.strictEqual(got.source, "auto");
    await learn.fromItems(u, [{ name: "Bluetooth speaker", category: "electronics_accessories" },
      { name: "Milk", category: "dairy_eggs" }]);
    const list = await store.interests(u);
    assert.deepStrictEqual(list.map((x) => x.detail), ["Bluetooth Speaker", "Running Shoes"]);
    // (The card that asks for the gender leads the row; the picks follow.)
    const offers = (await engine.forUser(u)).offers.filter((x) => !x.action);
    assert.strictEqual(offers[0].title, "Bluetooth Speaker");
    assert.strictEqual(offers[1].reason, "You mentioned this");
    assert.ok(offers.filter((x) => !x.action).every((x) => x.target.startsWith("https://")), "each opens a search for its item");
  });

  await test("each card gets a photo of its item: made once in the background, shared, served without sign-in", async () => {
    const images = require("../src/offers/images");
    await images._idle();
    made.length = 0;
    const u = await mkUser("photo"); await store.setConsent(u, true, { source: "offers_screen" });
    await learn.fromTurn(u, "I want to buy a 1.5 ton AC");
    await images._idle();
    const ac = () => made.filter((p) => /1\.5 ton ac/.test(p)).length;
    assert.strictEqual(ac(), 1);
    assert.match(made[0], /product photograph of 1\.5 ton ac, the product alone/);
    assert.match(made[0], /no people/);
    const o = (await engine.forUser(u)).offers.find((x) => !x.action);
    assert.match(o.image, /^\/offer-img\/[a-f0-9]{24}\.jpg$/, "the address is a hash, nothing readable");
    // A second user wanting the same thing reuses it.
    const v = await mkUser("photo2"); await store.setConsent(v, true, { source: "offers_screen" });
    await learn.fromTurn(v, "I'm looking for a 1.5 ton AC");
    await images._idle();
    assert.strictEqual(ac(), 1, "made once for everyone");
    assert.strictEqual((await engine.forUser(v)).offers.find((x) => !x.action).image, o.image);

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

  // 2026-12-09, phone test on build 266: the men's Jeans and Belts cards
  // showed a model in a blazer. Every shipped photo was looked at and is
  // pinned here to its item; a file under another item's key fails this.
  await test("photos: each shipped file is the one that was checked for ITS item, and no two cards share a picture", () => {
    const images = require("../src/offers/images");
    const fs = require("fs");
    const path = require("path");
    const crypto = require("crypto");
    const pinned = JSON.parse(fs.readFileSync(path.join(images.BUNDLED, "photos.json"), "utf8"));
    const files = fs.readdirSync(images.BUNDLED).filter((f) => f.endsWith(".jpg"));
    assert.deepStrictEqual(files.map((f) => f.slice(0, -4)).sort(), Object.keys(pinned).sort(), "every file is pinned, every pin has its file");
    const seen = new Map();
    for (const it of engine.STARTER_ITEMS) {
      const key = images.keyOf(it.p, it.k, it.g);
      const pin = pinned[key];
      if (!pin) continue;
      assert.deepStrictEqual([pin.item, pin.for], [it.t, it.g], `${key} is the photo of ${pin.item} (${pin.for}), not of ${it.t} (${it.g})`);
      const sum = crypto.createHash("sha256").update(fs.readFileSync(path.join(images.BUNDLED, `${key}.jpg`))).digest("hex");
      assert.strictEqual(sum, pin.sha256, `the ${it.t} (${it.g}) photo is not the file that was checked`);
      assert.ok(!seen.has(sum), `${it.t} and ${seen.get(sum)} show the same picture`);
      seen.set(sum, it.t);
    }
    assert.strictEqual(seen.size, files.length, "every shipped photo belongs to a starter card");
    // Swapping two files is caught: Jeans under the Belts key is not Belts.
    const k = (t) => images.keyOf(...((it) => [it.p, it.k, it.g])(engine.STARTER_ITEMS.find((x) => x.t === t && x.g === "m")));
    assert.notStrictEqual(pinned[k("Jeans")].sha256, pinned[k("Belts")].sha256);
    assert.strictEqual(pinned[k("Jeans")].item, "Jeans");
    // The shipped file wins over one made on the server earlier.
    const made = path.join(images.DIR, `${k("Jeans")}.jpg`);
    fs.mkdirSync(images.DIR, { recursive: true });
    fs.writeFileSync(made, Buffer.from("not the checked picture"));
    try {
      assert.strictEqual(images._existing(k("Jeans")), path.join(images.BUNDLED, `${k("Jeans")}.jpg`));
      // ...and with nothing making pictures here, one a server made in the
      // past is not served at all, even for an item with no shipped photo.
      const old = images.keyOf("a velvet blazer", "fashion", "m");
      fs.writeFileSync(path.join(images.DIR, `${old}.jpg`), Buffer.from("made long ago"));
      assert.ok(images._existing(old), "served while a maker is on");
      images._stubbedIs(false);
      try {
        assert.strictEqual(images._existing(old), null);
        assert.strictEqual(images.pathFor("a velvet blazer", "fashion", "m"), "");
        assert.strictEqual(images._existing(k("Jeans")), path.join(images.BUNDLED, `${k("Jeans")}.jpg`));
      } finally { images._stubbedIs(true); fs.unlinkSync(path.join(images.DIR, `${old}.jpg`)); }
      // All 45 starter cards have their photo: none is hidden any more.
      assert.strictEqual(files.length, engine.STARTER_ITEMS.length);
    } finally { fs.unlinkSync(made); }
  });

  await test("a card from someone's own interest shows that item's photo, or is not shown: never a card with no photo", async () => {
    const images = require("../src/offers/images");
    assert.strictEqual(engine.itemWords("Men's Belts"), engine.itemWords("a belt for men"));
    const jeans = engine.STARTER_ITEMS.find((x) => x.t === "Jeans" && x.g === "m");
    assert.strictEqual(engine.shippedPhoto("jeans", "m"), images.pathFor(jeans.p, jeans.k, "m"));
    assert.strictEqual(engine.shippedPhoto("jeans", "f"), "", "no women's jeans photo: none, not the men's");
    assert.strictEqual(engine.shippedPhoto("blazers", "m"), "", "a near miss is no photo");
    assert.strictEqual(engine.shippedPhoto("power bank", "f"), engine.shippedPhoto("Power Banks", "u"));
    const u = await mkUser("ownpick");
    await db.query("UPDATE users SET gender = 'male' WHERE id = $1", [u]);
    await store.setConsent(u, true, { source: "offers_screen" });
    await store.addInterest(u, { topic: "fashion", detail: "Jeans" });
    await store.addInterest(u, { topic: "fashion", detail: "Blazers" });
    // As on the server: nothing makes pictures (the other tests stub a maker).
    images._stubbedIs(false);
    try {
      const { offers } = await engine.forUser(u, { limit: 12 });
      const mine = offers.filter((o) => o.key.startsWith("interest:"));
      assert.deepStrictEqual(mine.map((o) => [o.title, o.image]), [["Jeans", images.pathFor(jeans.p, jeans.k, "m")]]);
      assert.ok(offers.filter((o) => !o.action).every((o) => o.image), "no card without a photo");
    } finally { images._stubbedIs(true); }
  });

  // Owner, 2026-12-08, the day For You went live: "the smartwatch is not
  // loading, nothing is loading ... don't let the server generate".
  await test("the pictures ship with the server: every pick shown has its photo at once, and the server makes none", async () => {
    const images = require("../src/offers/images");
    const fs = require("fs");
    const path = require("path");
    const shipped = fs.readdirSync(images.BUNDLED).filter((f) => /^[a-f0-9]{24}\.jpg$/.test(f));
    assert.ok(shipped.length >= 37, `${shipped.length} pictures shipped`);
    const starters = new Set(engine.STARTER_ITEMS.map((it) => `${images.keyOf(it.p, it.k, it.g)}.jpg`));
    assert.ok(shipped.every((f) => starters.has(f)), "only the starter cards' pictures are shipped");
    for (const f of shipped) {
      const b = fs.readFileSync(path.join(images.BUNDLED, f));
      assert.ok(b.length > 5000 && b[0] === 0xff && b[1] === 0xd8, `${f} is a JPEG`);
    }
    // Enough photographed picks for every kind of account to fill the row.
    for (const g of ["m", "f", "u"]) {
      const with_ = engine.startersFor(g, 20000).filter((it) => ["u", g].includes(it.g) && images.pathFor(it.p, it.k, it.g));
      assert.ok(with_.length >= engine.MIN_CARDS, `${g}: ${with_.length} photographed picks`);
    }
    for (const t of ["Smartwatches", "Sports Shoes"]) {
      const it = engine.STARTER_ITEMS.find((x) => x.t === t && x.g === "m");
      assert.ok(it && images.pathFor(it.p, it.k, it.g), `the men's ${t} card has its photo`);
    }
    // Making pictures at run time is off unless OFFER_IMAGE_GEN=on.
    assert.strictEqual(images.genOn(), false);
    const saved = process.env.OFFER_IMAGE_GEN;
    process.env.OFFER_IMAGE_GEN = "on";
    assert.strictEqual(images.genOn(), true);
    if (saved === undefined) delete process.env.OFFER_IMAGE_GEN; else process.env.OFFER_IMAGE_GEN = saved;
    // Served from the shipped folder, publicly, with nothing made first.
    const app = express();
    app.use("/offer-img", images.router());
    const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    try {
      const r = await fetch(`http://127.0.0.1:${server.address().port}/offer-img/${shipped[0]}`);
      assert.strictEqual(r.status, 200);
      assert.match(r.headers.get("content-type"), /jpeg/);
    } finally {
      server.close();
    }
  });

  await test("GET /go/<store>?q=: untracked it opens the search; tracked it opens the store and says so; another site is never opened", async () => {
    const app = express();
    app.use("/go", (req, _res, next) => { req.user = { sub: "" }; next(); }, require("../src/routes/go"));
    const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    try {
      const base = `http://127.0.0.1:${server.address().port}/go`;
      let j = await (await fetch(`${base}/flipkart?q=${encodeURIComponent("smart tv")}`)).json();
      assert.deepStrictEqual([j.url, j.tracked, j.landing], ["https://www.flipkart.com/", true, "home"]);
      const saved = process.env.CASHBACK_SANDBOX;
      delete process.env.CASHBACK_SANDBOX;
      try {
        j = await (await fetch(`${base}/flipkart?q=${encodeURIComponent("smart tv")}`)).json();
        assert.match(j.url, /flipkart\.com\/search\?q=smart%20tv/);
        assert.deepStrictEqual([j.tracked, j.landing], [false, undefined]);
      } finally {
        process.env.CASHBACK_SANDBOX = saved;
      }
      j = await (await fetch(`${base}/flipkart?url=${encodeURIComponent("https://evil.example/x")}`)).json();
      assert.match(j.url, /^https:\/\/www\.flipkart\.com\/$/);
    } finally {
      server.close();
    }
  });

  await test("an interest the user deletes is never learned again", async () => {
    const u = await mkUser("deleter"); await store.setConsent(u, true, { source: "offers_screen" });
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
      assert.strictEqual(r.j.consent.personal, false, "off until they turn it on");
      assert.strictEqual(r.j.consent.byDefault, true);
      assert.strictEqual(r.j.notice.version, store.NOTICE_VERSION);
      assert.deepStrictEqual(Object.keys(r.j.notice.optIn).sort(), ["body", "button", "title"]);
      assert.strictEqual(r.j.guide, undefined, "no guide: personal things only");
      assert.strictEqual(r.j.offers.length, engine.MIN_CARDS, "the card that asks, then fashion picks, from the first open");
      // An account with no gender is asked for it first, then for the yes.
      assert.deepStrictEqual(r.j.offers.slice(0, 2).map((o) => o.action), ["set_gender", "opt_in"]);
      assert.strictEqual(r.j.offers[0].title, "Set Who You Shop For");
      assert.deepStrictEqual(r.j.interests, []);
      // Nothing can be added while it is off.
      r = await call("POST", "/interests", { topic: "travel", detail: "Goa" });
      assert.strictEqual(r.status, 409);
      r = await call("PUT", "/consent", { on: true, noticeVersion: "old" });
      assert.strictEqual(r.status, 400);
      // The one tap on Home.
      r = await call("PUT", "/consent", { on: true, noticeVersion: store.NOTICE_VERSION, source: "for_you" });
      assert.strictEqual(r.j.personal, true);
      r = await call("GET", "/");
      assert.deepStrictEqual([r.j.consent.personal, r.j.consent.byDefault], [true, false]);
      assert.ok(!r.j.offers.some((o) => o.action === "opt_in"));
      assert.strictEqual(r.j.offers[0].action, "set_gender", "still asked for the gender, first, with Personalised Offers on");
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
