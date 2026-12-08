/**
 * AFFILIATE WRAP TESTS — `npm run test:affiliate-wrap`.
 *
 * Every place the product opens a shopping partner goes through our
 * tracking (src/affiliate/wrap.js, 2026-12-08). Checked here:
 *   - wrap(): a partner link we earn on comes back tracked, with pkg null
 *     (the phone must use the browser hop) and the click recorded for the
 *     user; an unknown site, an http link, a lookalike host and Amazon
 *     without our Associates tag come back unchanged.
 *   - the shopping hand-off (shop_from_list, POST /shopping/handoff) and
 *     its preview, which must count no clicks;
 *   - the voice tools that open a store (open_service_app,
 *     order_medicines, book_movie_tickets);
 *   - POST /shopping/track, Price compare's door.
 *
 * Needs DATABASE_URL pointing at a THROWAWAY database (clicks are written).
 */
const hasDb = Boolean(process.env.DATABASE_URL);
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgres://test:test@localhost:5432/test";
process.env.JWT_SECRET = process.env.JWT_SECRET || "affiliate-wrap-test-secret-affiliate-wrap-01";

const assert = require("assert");
const express = require("express");

const ENV = ["CASHBACK_SANDBOX", "CUELINKS_CID", "CUELINKS_SUBID_PARAM", "AMAZON_ASSOCIATE_TAG", "AMAZON_MODE",
  "AFFILIATE_ROUTES"];
function env(set) {
  for (const k of ENV) delete process.env[k];
  Object.assign(process.env, set);
}

const wrapMod = require("../src/affiliate/wrap");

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
  console.log("\naffiliate wrap — which partner a link is on");

  await test("a link is matched to its partner by host, subdomains included, https only", () => {
    const id = (u) => wrapMod.merchantFor(u)?.id || null;
    assert.strictEqual(id("https://www.myntra.com/kurti?rawQuery=kurti"), "myntra");
    assert.strictEqual(id("https://myntra.com/"), "myntra");
    assert.strictEqual(id("https://m.myntra.com/x"), "myntra");
    assert.strictEqual(id("https://in.bookmyshow.com/explore/search?q=dune"), "bookmyshow");
    assert.strictEqual(id("https://www.amazon.in/s?k=shoes"), "amazon");
    assert.strictEqual(id("https://www.amazon.in/amazonfashion/kurtas"), "amazonfashion");
    assert.strictEqual(id("http://www.myntra.com/"), null);
    assert.strictEqual(id("https://evilmyntra.com/"), null);
    assert.strictEqual(id("https://myntra.com.evil.example/"), null);
    assert.strictEqual(id("https://example.com/"), null);
    assert.strictEqual(id("not a url"), null);
  });

  if (!hasDb) {
    console.log("\n(no DATABASE_URL — the click and tool checks need a throwaway database)");
    console.log(`\n${passed} passed`);
    return;
  }

  const db = require("../src/db");
  const store = require("../src/cashback/store");
  await store.migrate();
  const stamp = Date.now();
  const u = await db.createUser({ email: `wrap-${stamp}@example.test`, name: "Wrap Test" });
  const userId = Number(u.id);
  const clicks = () => db.query(
    "SELECT merchant, tracked, network, click_id FROM affiliate_clicks WHERE user_id = $1 ORDER BY id", [userId]);

  try {
    console.log("\naffiliate wrap — tracked links");

    await test("a store's own address is wrapped, pkg null, and the click recorded for the user (sandbox)", async () => {
      env({ CASHBACK_SANDBOX: "on" });
      const before = (await clicks()).length;
      const url = "https://www.myntra.com/";
      const w = await wrapMod.wrap(url, { userId, pkg: "com.myntra.android" });
      assert.strictEqual(w.tracked, true);
      assert.strictEqual(w.pkg, null);
      assert.strictEqual(w.merchant, "myntra");
      assert.strictEqual(w.url, url); // the sandbox opens the partner plainly
      const rows = await clicks();
      assert.strictEqual(rows.length, before + 1);
      const last = rows[rows.length - 1];
      assert.strictEqual(last.merchant, "myntra");
      assert.strictEqual(last.tracked, true);
      assert.strictEqual(last.network, "sandbox");
      assert.ok(last.click_id && last.click_id.length >= 10);
    });

    await test("with Cuelinks the link is the network's, carrying the click id as sub-id and only the store's address", async () => {
      env({ CUELINKS_CID: "12345" });
      const w = await wrapMod.wrap("https://www.myntra.com/", { userId, pkg: "com.myntra.android" });
      assert.strictEqual(w.tracked, true);
      assert.strictEqual(w.pkg, null);
      const t = new URL(w.url);
      assert.strictEqual(t.hostname, "linksredirect.com");
      assert.strictEqual(t.searchParams.get("url"), "https://www.myntra.com/");
      const rows = await clicks();
      assert.strictEqual(t.searchParams.get("subid"), rows[rows.length - 1].click_id);
    });

    // Review, 2026-12-08: a search handed to a network told it what the
    // person was looking for. Wrap never sends one, and never changes where
    // the link goes either.
    await test("a search or a product page is NEVER put through a network: it opens as asked, untracked, no click", async () => {
      for (const set of [{ CUELINKS_CID: "12345" }, { CASHBACK_SANDBOX: "on" }]) {
        env(set);
        for (const url of ["https://www.myntra.com/kurti?rawQuery=kurti", "https://www.flipkart.com/boat-airdopes-141/p/itm123",
          "https://www.1mg.com/search/all?name=metformin%20500"]) {
          const before = (await clicks()).length;
          const w = await wrapMod.wrap(url, { userId, pkg: "com.example.app" });
          assert.deepStrictEqual([w.url, w.pkg, w.tracked], [url, "com.example.app", false], JSON.stringify(set));
          assert.strictEqual((await clicks()).length, before, "nothing is recorded as tracked");
        }
      }
    });

    await test("an unknown site is unchanged, pkg kept, no click", async () => {
      env({ CASHBACK_SANDBOX: "on" });
      const before = (await clicks()).length;
      const url = "https://www.meesho.com/search?q=saree";
      const w = await wrapMod.wrap(url, { userId, pkg: "com.meesho.supply" });
      assert.deepStrictEqual(w, { url, pkg: "com.meesho.supply", tracked: false, merchant: null });
      assert.strictEqual((await clicks()).length, before);
    });

    await test("Amazon is unchanged without AMAZON_ASSOCIATE_TAG (never through Cuelinks), and tagged with it", async () => {
      env({ CASHBACK_SANDBOX: "on", CUELINKS_CID: "12345" });
      const before = (await clicks()).length;
      const url = "https://www.amazon.in/s?k=running%20shoes";
      const w = await wrapMod.wrap(url, { userId, pkg: "in.amazon.mShop.android.shopping" });
      assert.strictEqual(w.tracked, false);
      assert.strictEqual(w.url, url);
      assert.strictEqual(w.pkg, "in.amazon.mShop.android.shopping");
      assert.strictEqual((await clicks()).length, before);
      // A tag alone is not enough: AMAZON_MODE=commission switches it on.
      env({ AMAZON_ASSOCIATE_TAG: "ours-21" });
      assert.strictEqual((await wrapMod.wrap(url, { userId })).tracked, false);
      env({ AMAZON_ASSOCIATE_TAG: "ours-21", AMAZON_MODE: "commission" });
      const t = await wrapMod.wrap(url, { userId, pkg: "in.amazon.mShop.android.shopping" });
      assert.strictEqual(t.tracked, true);
      assert.strictEqual(t.pkg, null);
      assert.strictEqual(new URL(t.url).searchParams.get("tag"), "ours-21");
      assert.strictEqual(new URL(t.url).searchParams.get("k"), "running shoes");
    });

    await test("a partner we earn nothing on (Blinkit) keeps its link and app", async () => {
      env({ CASHBACK_SANDBOX: "on", CUELINKS_CID: "12345" });
      const w = await wrapMod.wrap("https://blinkit.com/s/?q=curd", { userId, pkg: "com.grofers.customerapp" });
      assert.strictEqual(w.tracked, false);
      assert.strictEqual(w.pkg, "com.grofers.customerapp");
    });

    console.log("\nthe shopping hand-off");
    const { buildHandoff } = require("../src/shopping/handoff");
    const lines = [
      { id: 1, name: "kurti", details: "blue floral M", category: "clothing_footwear", store: "myntra" },
      { id: 2, name: "curd", category: "dairy_eggs" },
    ];

    await test("shop_from_list / POST /shopping/handoff: a line's search is never put through a network; an Amazon line carries our tag", async () => {
      env({ CASHBACK_SANDBOX: "on" });
      const before = (await clicks()).length;
      const h = await buildHandoff(userId, lines, { groceryApp: "blinkit", remember: false });
      assert.ok(h.action, "the hand-off is ready");
      const by = Object.fromEntries(h.action.groups.map((g) => [g.app, g]));
      // The Myntra line opens on the kurti, in Myntra's app, exactly as asked.
      assert.strictEqual(by.myntra.pkg, "com.myntra.android");
      assert.match(decodeURIComponent(by.myntra.items[0].url), /^https:\/\/www\.myntra\.com\/.*kurti/);
      assert.strictEqual(by.blinkit.pkg, "com.grofers.customerapp");
      assert.strictEqual((await clicks()).length, before, "no tracked click");
      // Amazon's own tag is not a network: the search stays, tagged.
      env({ AMAZON_ASSOCIATE_TAG: "myassistant-21", AMAZON_MODE: "commission" });
      const az = await buildHandoff(userId, [{ id: 3, name: "usb cable", category: "electronics", store: "amazon" }],
        { groceryApp: "blinkit", remember: false });
      const g = az.action.groups.find((x) => x.app === "amazon");
      assert.strictEqual(g.pkg, null, "a tagged link opens as a link");
      const u = new URL(g.items[0].url);
      assert.strictEqual(u.hostname, "www.amazon.in");
      assert.strictEqual(u.searchParams.get("tag"), "myassistant-21");
      assert.strictEqual(u.searchParams.get("k"), "usb cable");
    });

    await test("the hand-off's preview (track: false) counts no click and keeps the app", async () => {
      env({ CASHBACK_SANDBOX: "on" });
      const before = (await clicks()).length;
      const h = await buildHandoff(userId, lines, { groceryApp: "blinkit", remember: false, track: false });
      const by = Object.fromEntries(h.groups.map((g) => [g.app, g]));
      assert.strictEqual(by.myntra.pkg, "com.myntra.android");
      assert.strictEqual((await clicks()).length, before);
    });

    await test("with nothing tracked, the hand-off is exactly as before", async () => {
      env({});
      const h = await buildHandoff(userId, lines, { groceryApp: "blinkit", remember: false });
      const by = Object.fromEntries(h.action.groups.map((g) => [g.app, g]));
      assert.strictEqual(by.myntra.pkg, "com.myntra.android");
    });

    console.log("\nvoice tools that open a store");
    const registry = require("../src/tools/registry");
    require("../src/tools/builtins").registerBuiltins();
    const ctx = { userId, platform: "android", appBuild: 260, source: "text" };

    await test("open_service_app on Flipkart with a search: the search itself, never a tracked link that drops it", async () => {
      env({ CASHBACK_SANDBOX: "on" });
      const r = await registry.get("open_service_app").execute({ service: "flipkart", query: "boat earbuds" }, ctx);
      assert.strictEqual(r.ok, true);
      // A search: opened as asked, in the store's app, and what she says stays true.
      assert.match(r.deviceAction.url, /^intent:\/\/www\.flipkart\.com\/search\?q=boat%20earbuds.*package=com\.flipkart\.android/);
      assert.match(r.speak, /boat earbuds/);
      env({});
      const plain = await registry.get("open_service_app").execute({ service: "flipkart", query: "boat earbuds" }, ctx);
      assert.strictEqual(plain.deviceAction.url, r.deviceAction.url);
    });

    await test("open_service_app on Blinkit keeps its intent:// (we earn nothing there)", async () => {
      env({ CASHBACK_SANDBOX: "on" });
      const r = await registry.get("open_service_app").execute({ service: "blinkit", query: "milk" }, ctx);
      assert.match(r.deviceAction.url, /^intent:\/\/blinkit\.com\/.*package=com\.grofers\.customerapp/);
    });

    // Review, 2026-12-08: this went through the network, medicine name and all.
    await test("order_medicines opens Tata 1mg on the medicine DIRECTLY: no network ever sees its name", async () => {
      env({ CUELINKS_CID: "12345" });
      const before = (await clicks()).length;
      const r = await registry.get("order_medicines").execute({ items: ["Dolo 650"] }, ctx);
      assert.strictEqual(r.deviceAction.url, "https://www.1mg.com/search/all?name=Dolo%20650");
      assert.ok(!/linksredirect/.test(r.deviceAction.url));
      assert.strictEqual((await clicks()).length, before, "and no tracked click is recorded");
    });

    await test("book_movie_tickets opens BookMyShow on the film, directly", async () => {
      env({ CUELINKS_CID: "12345" });
      const r = await registry.get("book_movie_tickets").execute({ title: "Dune", city: "Bengaluru" }, ctx);
      const t = new URL(r.deviceAction.url);
      // The film asked for, straight at BookMyShow: no network sees the title.
      assert.ok(!/linksredirect/.test(r.deviceAction.url), r.deviceAction.url);
      assert.match(decodeURIComponent(r.deviceAction.url), /bookmyshow\.com\/explore\/search\?q=Dune/);
      assert.ok(t.protocol === "https:" || t.protocol === "intent:");
    });

    console.log("\nPOST /shopping/track (Price compare)");
    const app = express();
    app.use(express.json());
    app.use("/shopping", (req, _res, next) => { req.user = { sub: String(userId) }; next(); },
      require("../src/shopping/routes"));
    const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    const post = async (body) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/shopping/track`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() };
    };
    try {
      await test("a product a price comparison found opens as it is (no network is told which); Amazon's carries our tag; a bad one is refused", async () => {
        env({ CUELINKS_CID: "12345", AMAZON_ASSOCIATE_TAG: "myassistant-21", AMAZON_MODE: "commission" });
        const link = "https://www.flipkart.com/boat-airdopes-141/p/itm123";
        const a = await post({ url: link });
        assert.strictEqual(a.status, 200);
        assert.deepStrictEqual(a.body, { url: link, tracked: false });
        const z = await post({ url: "https://www.amazon.in/dp/B0TEST1234" });
        assert.strictEqual(z.body.tracked, true);
        assert.strictEqual(new URL(z.body.url).pathname, "/dp/B0TEST1234");
        assert.strictEqual(new URL(z.body.url).searchParams.get("tag"), "myassistant-21");
        const b = await post({ url: "https://www.google.com/search?q=x" });
        assert.deepStrictEqual(b.body, { url: "https://www.google.com/search?q=x", tracked: false });
        assert.strictEqual((await post({ url: 42 })).status, 400);
      });
    } finally {
      server.close();
    }
  } finally {
    env({});
    await db.run("DELETE FROM affiliate_clicks WHERE user_id = $1", [userId]).catch(() => {});
    await db.run("DELETE FROM users WHERE id = $1", [userId]).catch(() => {});
  }

  console.log(`\n${passed} passed${process.exitCode ? " — FAILURES above" : ""}`);
  process.exit(process.exitCode || 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
