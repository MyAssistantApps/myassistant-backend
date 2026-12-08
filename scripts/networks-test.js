/**
 * AFFILIATE NETWORK ADAPTERS — `npm run test:networks`.
 *
 * Part 1 (always): each network's link carries our click id as its own
 * sub-id parameter and lands on the page asked for; routing picks the
 * configured network (AFFILIATE_ROUTES first); Amazon is untracked unless
 * AMAZON_MODE=commission and never earns cashback; each network's postback
 * is read under its own field names and status words.
 *
 * Part 2 (only with DATABASE_URL, a THROWAWAY database): a postback per
 * network over HTTP (a wrong secret is a 404), the same purchase twice is
 * one row, and the reconcile records what a postback missed exactly once.
 */
const hasDb = Boolean(process.env.DATABASE_URL);
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgres://test:test@localhost:5432/test";
process.env.JWT_SECRET = process.env.JWT_SECRET || "networks-test-secret-networks-test-secret-01";

const assert = require("assert");
const express = require("express");

const KEYS = ["CASHBACK", "CASHBACK_HOOK_SECRET", "CASHBACK_SANDBOX", "CUELINKS_CID", "CUELINKS_API_KEY", "CUELINKS_SUBID_PARAM",
  "ADMITAD_LINKS", "ADMITAD_CLIENT_ID", "ADMITAD_CLIENT_SECRET", "VCOMMISSION_AFF_ID", "VCOMMISSION_OFFERS",
  "INVOLVEASIA_AFF_ID", "INVOLVEASIA_OFFERS", "INRDEALS_LINKS", "IMPACT_LINKS", "AWIN_PUBLISHER_ID", "AWIN_MERCHANTS",
  "AFFILIATE_ROUTES", "AMAZON_ASSOCIATE_TAG", "AMAZON_MODE", "CASHBACK_NETWORKS"];
function env(set) {
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, set);
}

/** Every network set up, each running a different partner. */
const ALL = {
  CUELINKS_CID: "777",
  ADMITAD_LINKS: JSON.stringify({ ajio: "https://ad.admitad.com/g/abc123/" }),
  VCOMMISSION_AFF_ID: "55", VCOMMISSION_OFFERS: JSON.stringify({ agoda: "901" }),
  INVOLVEASIA_AFF_ID: "66", INVOLVEASIA_OFFERS: JSON.stringify({ purplle: "902" }),
  INRDEALS_LINKS: JSON.stringify({ croma: "https://inr.deals/track?id=ab&src=app&url={url}&subid={click}" }),
  IMPACT_LINKS: JSON.stringify({ tatacliq: "https://tatacliq.sjv.io/c/1/2/3" }),
  AWIN_PUBLISHER_ID: "4242", AWIN_MERCHANTS: JSON.stringify({ booking: "6776" }),
};

const merchants = require("../src/affiliate/merchants");
const networks = require("../src/affiliate/networks");
const service = require("../src/cashback/service");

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
const M = (id) => merchants.BY_ID.get(id);
const page = (id) => `${M(id).url.replace(/\/$/, "")}/some/item?q=shoes`;

(async () => {
  console.log("\nnetworks — links");

  await test("nothing set up: every link opens untracked, exactly as before", () => {
    env({});
    for (const m of merchants.MERCHANTS) {
      const t = merchants.trackedUrl(m, null, { clickId: "c1" });
      assert.strictEqual(t.tracked, false, m.id);
      assert.strictEqual(t.url, m.url);
    }
    assert.strictEqual(networks.configured().length, 0);
  });

  // Review, 2026-12-08: a network link carries its destination in the open,
  // so a search page handed to it told the network what the person wanted.
  await test("each network: our click id as its own sub-id, and ONLY the store's own address, never the page asked for", () => {
    env(ALL);
    const home = (id) => M(id).url;
    const cases = [
      ["myntra", "cuelinks", (u) => u.hostname === "linksredirect.com" && u.searchParams.get("cid") === "777"
        && u.searchParams.get("subid") === "CLK" && u.searchParams.get("url") === home("myntra")],
      ["ajio", "admitad", (u) => u.pathname === "/g/abc123/" && u.searchParams.get("subid") === "CLK"
        && u.searchParams.get("ulp") === home("ajio")],
      ["agoda", "vcommission", (u) => u.searchParams.get("offer_id") === "901" && u.searchParams.get("aff_id") === "55"
        && u.searchParams.get("aff_sub") === "CLK" && u.searchParams.get("url") === home("agoda")],
      ["purplle", "involveasia", (u) => u.hostname === "invol.co" && u.searchParams.get("offer_id") === "902"
        && u.searchParams.get("aff_sub") === "CLK" && u.searchParams.get("url") === home("purplle")],
      ["croma", "inrdeals", (u) => u.searchParams.get("subid") === "CLK" && u.searchParams.get("url") === home("croma")],
      ["tatacliq", "impact", (u) => u.searchParams.get("subId1") === "CLK" && u.searchParams.get("u") === home("tatacliq")],
      ["booking", "awin", (u) => u.searchParams.get("awinmid") === "6776" && u.searchParams.get("awinaffid") === "4242"
        && u.searchParams.get("clickref") === "CLK" && u.searchParams.get("ued") === home("booking")],
    ];
    for (const [id, net, ok] of cases) {
      const t = merchants.trackedUrl(M(id), page(id), { clickId: "CLK" });
      assert.strictEqual(t.network, net, id);
      assert.strictEqual(t.tracked, true, id);
      assert.ok(ok(new URL(t.url)), `${id}: ${t.url}`);
      assert.ok(!/shoes|some%2Fitem|some\/item/i.test(t.url), `${id}: the page asked for is on the network's link: ${t.url}`);
      assert.strictEqual(t.landing, "home", `${id}: the caller is told the store opens on its front page`);
      // The store itself, with no page asked for: the same link, and nothing to tell.
      const plain = merchants.trackedUrl(M(id), null, { clickId: "CLK" });
      assert.strictEqual(plain.url, t.url, id);
      assert.strictEqual(plain.landing, "", id);
    }
    // A real search, as For You and the voice tools build it.
    const search = merchants.searchUrl(M("myntra"), "diabetes socks for my father");
    const t = merchants.trackedUrl(M("myntra"), search, { clickId: "CLK" });
    assert.ok(!/diabetes|father|socks/i.test(decodeURIComponent(t.url)), t.url);
    assert.strictEqual(networks.configured().length, 7);
  });

  await test("medicines and insurance asked for by page open the store directly, untracked; opened plainly they are tracked", () => {
    env(ALL);
    for (const id of ["tata1mg", "pharmeasy", "apollo247", "netmeds", "policybazaar", "acko"]) {
      assert.strictEqual(merchants.isPrivate(M(id)), true, id);
      const asked = `${M(id).url.replace(/\/$/, "")}/search/all?name=${encodeURIComponent("metformin 500")}`;
      const t = merchants.trackedUrl(M(id), asked, { clickId: "CLK" });
      assert.deepStrictEqual([t.tracked, t.network, t.url], [false, "", asked], `${id}: straight to the store, no network`);
      const plain = merchants.trackedUrl(M(id), null, { clickId: "CLK" });
      assert.strictEqual(plain.tracked, true, `${id}: the store itself is tracked like any other`);
      assert.ok(!/metformin/i.test(plain.url));
    }
    assert.strictEqual(merchants.isPrivate(M("myntra")), false);
    // The sandbox behaves as a network does.
    env({ CASHBACK_SANDBOX: "on" });
    const med = merchants.trackedUrl(M("tata1mg"), "https://www.1mg.com/search/all?name=metformin", { clickId: "CLK" });
    assert.deepStrictEqual([med.tracked, med.url], [false, "https://www.1mg.com/search/all?name=metformin"]);
    const shop = merchants.trackedUrl(M("myntra"), "https://www.myntra.com/kurti?rawQuery=kurti", { clickId: "CLK" });
    assert.deepStrictEqual([shop.tracked, shop.network, shop.url, shop.landing], [true, "sandbox", "https://www.myntra.com/", "home"]);
    // Nothing set up: the page asked for, as it always was.
    env({});
    const none = merchants.trackedUrl(M("myntra"), "https://www.myntra.com/kurti?rawQuery=kurti", { clickId: "CLK" });
    assert.deepStrictEqual([none.tracked, none.url], [false, "https://www.myntra.com/kurti?rawQuery=kurti"]);
  });

  await test("a page on another site is never wrapped: the partner's home page is used instead", () => {
    env(ALL);
    const t = merchants.trackedUrl(M("ajio"), "https://evil.example/x", { clickId: "CLK" });
    assert.strictEqual(new URL(t.url).searchParams.get("ulp"), M("ajio").url);
  });

  await test("routing: a brand's own programme first, Cuelinks for the rest, AFFILIATE_ROUTES overrides", () => {
    env(ALL);
    assert.strictEqual(networks.routeFor(M("ajio")).id, "admitad");
    assert.strictEqual(networks.routeFor(M("nykaa")).id, "cuelinks");
    env({ ...ALL, AFFILIATE_ROUTES: JSON.stringify({ ajio: ["cuelinks"] }) });
    assert.strictEqual(networks.routeFor(M("ajio")).id, "cuelinks");
    // A route to a network that is not set up falls through to one that is.
    env({ ...ALL, CUELINKS_CID: "", AFFILIATE_ROUTES: JSON.stringify({ ajio: ["cuelinks"] }) });
    assert.strictEqual(networks.routeFor(M("ajio")).id, "admitad");
    assert.strictEqual(networks.routeFor(M("nykaa")), null);
  });

  await test("Amazon: untracked by default even with a tag; AMAZON_MODE=commission tags it; never cashback", () => {
    env({ ...ALL, AMAZON_ASSOCIATE_TAG: "ours-21" });
    let t = merchants.trackedUrl(M("amazon"), null, { clickId: "CLK" });
    assert.strictEqual(t.tracked, false);
    assert.strictEqual(merchants.amazonMode(), "off");
    env({ ...ALL, AMAZON_ASSOCIATE_TAG: "ours-21", AMAZON_MODE: "commission", CASHBACK: "on" });
    t = merchants.trackedUrl(M("amazon"), null, { clickId: "CLK" });
    assert.strictEqual(new URL(t.url).searchParams.get("tag"), "ours-21");
    assert.ok(!t.url.includes("CLK"), "no sub-id on Amazon");
    assert.strictEqual(service.eligible(M("amazon"), null), false, "Amazon never earns cashback");
    assert.ok(!merchants.trackedUrl(M("amazonfashion"), null).url.includes("linksredirect"), "never through a network");
  });

  console.log("\nnetworks — postbacks");

  await test("each network's postback is read under its own names and status words", () => {
    env(ALL);
    // The purchase's id is transaction_id and our commission is commission,
    // for every network (review, 2026-12-08); the rest by its own names.
    const cases = [
      ["cuelinks", { transaction_id: "CL1", id: "900001", sub_id: "c-1", commission: "120.50", user_commission: "96.40", sale_amount: "2,410", status: "payable", store_name: "Myntra" },
        { networkTxnId: "CL1", clickId: "c-1", commissionPaise: 12050, salePaise: 241000, status: "confirmed", merchantName: "Myntra" }],
      ["cuelinks", { transaction_id: "CL2", sub_id: "c-1", commission: "1", status: "validated" }, { status: "pending" }],
      // Only "id", or only "user_commission": not read as the id or the amount.
      ["cuelinks", { id: "900002", sub_id: "c-1", user_commission: "50", status: "payable" }, { networkTxnId: "", commissionPaise: null }],
      ["admitad", { transaction_id: "AD1", subid: "c-2", commission: "45", sale_amount: "900", status: "approved", store: "AJIO", currency: "INR" },
        { networkTxnId: "AD1", clickId: "c-2", commissionPaise: 4500, status: "confirmed", merchantName: "AJIO", currency: "INR" }],
      ["admitad", { transaction_id: "AD2", subid: "c-2", status: "declined" }, { status: "rejected" }],
      ["admitad", { transaction_id: "AD3", subid: "c-2", status: "approved_but_stalled" }, { status: "pending" }],
      ["admitad", { transaction_id: "AD4", subid: "c-2", status: "pending" }, { status: "pending" }],
      // "approved" confirms on Admitad only: elsewhere the network has not paid us yet.
      ["vcommission", { transaction_id: "VC1", aff_sub: "c-3", commission: "30", sale_amount: "600", status: "approved", store: "Agoda" },
        { networkTxnId: "VC1", clickId: "c-3", commissionPaise: 3000, status: "pending" }],
      ["involveasia", { transaction_id: "IA1", aff_sub: "c-4", commission: "12", conversion_status: "rejected" },
        { networkTxnId: "IA1", clickId: "c-4", commissionPaise: 1200, status: "rejected" }],
      ["impact", { transaction_id: "IM1", SubId1: "c-5", commission: "9.99", Status: "REVERSED" }, { networkTxnId: "IM1", clickId: "c-5", status: "rejected" }],
      ["awin", { transaction_id: "AW1", clickRef: "c-6", commission: "88", transactionAmount: "1000", merchantName: "Booking.com" },
        { networkTxnId: "AW1", clickId: "c-6", commissionPaise: 8800, salePaise: 100000, status: "pending" }],
      ["inrdeals", { transaction_id: "IN1", subid: "c-7", commission: "5", status: "paid" }, { networkTxnId: "IN1", clickId: "c-7", status: "confirmed" }],
    ];
    for (const [net, src, want] of cases) {
      const r = service.readReport(net, src);
      for (const [k, v] of Object.entries(want)) assert.strictEqual(r[k], v, `${net} ${k}: ${JSON.stringify(src)}`);
    }
  });

  await test("every configured network can report; one that is not set up cannot", () => {
    env(ALL);
    for (const id of ["cuelinks", "admitad", "vcommission", "involveasia", "inrdeals", "impact", "awin"]) {
      assert.ok(service.networks().includes(id), id);
    }
    env({ CUELINKS_CID: "777" });
    assert.ok(!service.networks().includes("admitad"));
  });

  if (!hasDb) {
    console.log(`\n${passed} passed (database part skipped: set DATABASE_URL to a throwaway database)`);
    return;
  }

  console.log("\nnetworks — with a database");
  const db = require("../src/db");
  await db.init();
  const store = require("../src/cashback/store");
  await store.migrate();
  const tag = String(Date.now()).slice(-7);
  const uid = Number((await db.one(
    `INSERT INTO users (email, name, persona, profession, created_at) VALUES ($1,'Net','personal','',$2) RETURNING id`,
    [`net-${tag}@example.test`, Date.now()])).id);
  const click = async (merchant, network) => {
    const id = store.newClickId();
    await store.recordClick({ userId: uid, merchant, tracked: true, network, clickId: id });
    return id;
  };
  const SECRET = "n".repeat(48);

  await test("over HTTP: each network's postback is recorded once; a wrong secret is a 404", async () => {
    env({ ...ALL, CASHBACK: "on", CASHBACK_HOOK_SECRET: SECRET });
    const app = express();
    app.use(express.json());
    app.use("/cashback", require("../src/cashback/routes").hooks);
    const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}/cashback`;
    try {
      const c = await click("ajio", "admitad");
      const q = new URLSearchParams({ transaction_id: `AD-${tag}`, subid: c, commission: "45", sale_amount: "900", status: "pending", store: "AJIO" });
      assert.strictEqual((await fetch(`${base}/admitad/hook/${"x".repeat(48)}?${q}`)).status, 404, "wrong secret");
      let r = await (await fetch(`${base}/admitad/hook/${SECRET}?${q}`)).json();
      assert.strictEqual(r.ok, true);
      const again = await (await fetch(`${base}/admitad/hook/${SECRET}?${q}`)).json();
      assert.strictEqual(again.id, r.id, "the same purchase twice is one row");
      const row = await store.txnById(r.id);
      assert.strictEqual(row.userId, uid, "matched to the user by the click id");
      assert.strictEqual(row.merchant, "ajio");
      assert.strictEqual(row.commissionPaise, 4500);
      assert.strictEqual(row.cashbackPaise, 4500, "100% to the user (owner, 2026-12-08)");
      // Awin posts JSON.
      const c2 = await click("booking", "awin");
      r = await (await fetch(`${base}/awin/hook/${SECRET}`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ transaction_id: `AW-${tag}`, clickRef: c2, commission: "88", transactionAmount: "1000", merchantName: "Booking.com" }) })).json();
      assert.strictEqual((await store.txnById(r.id)).merchant, "booking");
      // A network that is not set up has no URL.
      env({ CASHBACK: "on", CASHBACK_HOOK_SECRET: SECRET, CUELINKS_CID: "777" });
      assert.strictEqual((await fetch(`${base}/admitad/hook/${SECRET}?${q}`)).status, 404);
    } finally {
      server.close();
    }
  });

  // The API as developers.cuelinks.com documents it (read 2026-12-08):
  // GET /pub_api/v3/transactions → { data: [...], meta: { next_page } }, each
  // row with `id` and `user_commission`; updated_since for what changed.
  const clRow = (id, sub, status, extra = {}) => ({ id, campaign_id: 101, campaign_name: "Myntra", campaign_type: "CPS",
    transaction_date: "2026-12-08", status, sale_amount: "1500.00", currency: "INR", user_commission: "75.00",
    merchant_reference_id: "NW-1", order_id: "OD1", sub_id: sub, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...extra });
  const clPage = (rows, next = null) => ({ ok: true, json: async () => ({ data: rows, meta: { page: 1, per_page: 200, total: rows.length, total_pages: next ? 2 : 1, next_page: next, prev_page: null } }) });

  await test("reconcile: a purchase a postback missed is recorded once, and an update moves it on", async () => {
    env({ ...ALL, CASHBACK: "on", CUELINKS_API_KEY: "k" });
    const c = await click("myntra", "cuelinks");
    let status = "pending";
    const calls = [];
    const id = Number(`81${tag}`);
    const fetchFn = async (u, opts) => {
      calls.push({ url: String(u), auth: opts && opts.headers && opts.headers.Authorization });
      return clPage([clRow(id, c, status)]);
    };
    const reconcile = require("../src/affiliate/reconcile");
    let out = await reconcile.runOnce({ fetchFn });
    assert.strictEqual(out.cuelinks.recorded, 1);
    assert.strictEqual(calls[0].auth, "Token k", "the Token scheme, not Bearer");
    const asked = new URL(calls[0].url);
    assert.strictEqual(`${asked.origin}${asked.pathname}`, "https://developers.cuelinks.com/pub_api/v3/transactions");
    assert.ok(!Number.isNaN(Date.parse(asked.searchParams.get("updated_since"))), "updated_since is an ISO time");
    assert.deepStrictEqual([asked.searchParams.get("sort"), asked.searchParams.get("order"), asked.searchParams.get("page")], ["updated_at", "asc", "1"]);
    out = await reconcile.runOnce({ fetchFn });
    assert.strictEqual(out.cuelinks.recorded, 0, "seen again: nothing new");
    status = "payable";
    out = await reconcile.runOnce({ fetchFn });
    assert.strictEqual(out.cuelinks.recorded, 1, "the status moved on");
    const row = await db.one("SELECT status, user_id, commission_paise FROM cashback_txns WHERE network = 'cuelinks' AND network_txn_id = $1", [String(id)]);
    assert.deepStrictEqual([row.status, Number(row.user_id), Number(row.commission_paise)], ["confirmed", uid, 7500],
      "filed under the API's id, at user_commission");
    // A network whose API fails is reported, not thrown.
    out = await reconcile.runOnce({ fetchFn: async () => ({ ok: false, status: 503 }) });
    assert.match(out.cuelinks.error, /503/);
  });

  await test("reconcile follows meta.next_page to the end, and leaves out rows older than it asked for", async () => {
    env({ ...ALL, CASHBACK: "on", CUELINKS_API_KEY: "k" });
    const cuelinks = require("../src/affiliate/networks/cuelinks");
    const since = Date.now() - 3 * 86_400_000;
    const pages = [];
    const fetchFn = async (u) => {
      const page = Number(new URL(String(u)).searchParams.get("page"));
      pages.push(page);
      if (page === 1) return clPage([clRow(1, "a", "pending"), clRow(2, "b", "pending", { updated_at: new Date(since - 86_400_000).toISOString() })], 2);
      if (page === 2) return clPage([clRow(3, "c", "validated")], 3);
      if (page === 3) return clPage([clRow(4, "d", "paid", { user_commission: null })], null);
      throw new Error("asked for a page that does not exist");
    };
    const rows = await cuelinks.pull({ since, fetchFn });
    assert.deepStrictEqual(pages, [1, 2, 3], "every page the API named, and no more");
    assert.deepStrictEqual(rows.map((r) => r.transaction_id), ["1", "3", "4"], "the row last changed before the window is left out");
    assert.deepStrictEqual(Object.keys(rows[0]).sort(),
      ["commission", "currency", "sale_amount", "status", "store_name", "sub_id", "transaction_date", "transaction_id"]);
    assert.deepStrictEqual([rows[0].commission, rows[0].store_name, rows[0].sub_id, rows[0].currency], ["75.00", "Myntra", "a", "INR"]);
    // No amount yet (the API says null until it has one): read as unknown, not as zero rupees paid.
    assert.strictEqual(service.readReport("cuelinks", rows[2]).commissionPaise, null);
    // A page that names itself as the next one ends the loop instead of spinning.
    let n = 0;
    await cuelinks.pull({ since, fetchFn: async () => { n++; return clPage([clRow(9, "z", "pending")], 1); } });
    assert.strictEqual(n, 1);
  });

  await test("the Cuelinks postback as it is set up: every status it sends, read under our names", () => {
    env({ ...ALL, CASHBACK: "on" });
    // GET /cashback/cuelinks/hook/<secret>?transaction_id=…&sub_id=…&commission=…
    const hook = (status) => service.readReport("cuelinks", { transaction_id: "7700123", sub_id: "c-1", commission: "67.5",
      sale_amount: "1500.0", status, store_name: "Flipkart", transaction_date: "2026-12-08", currency: "INR" });
    const first = hook("Pending");
    assert.deepStrictEqual([first.networkTxnId, first.clickId, first.commissionPaise, first.salePaise, first.merchantName, first.currency],
      ["7700123", "c-1", 6750, 150000, "Flipkart", "INR"]);
    assert.ok(first.occurredAt > 0, "the transaction's date is read");
    for (const [word, want] of [["Pending", "pending"], ["pending", "pending"], ["Validated", "pending"], ["Payable", "confirmed"],
      ["invoice_raised", "confirmed"], ["Paid", "confirmed"], ["Rejected", "rejected"]]) {
      const r = hook(word);
      assert.deepStrictEqual([r.status, r.statusWord], [want, ""], `${word} is a status we know`);
    }
  });

  // Review, 2026-12-08: the adapter read "id" before "transaction_id" (and
  // "user_commission" before "commission") while existing rows were filed
  // under transaction_id, so a second report of one purchase made a second
  // row that could be withdrawn as well.
  await test("one purchase through the postback, the reconcile and the postback again is ONE row at ONE amount", async () => {
    env({ ...ALL, CASHBACK: "on", CASHBACK_HOOK_SECRET: SECRET, CUELINKS_API_KEY: "k" });
    const app = express();
    app.use(express.json());
    app.use("/cashback", require("../src/cashback/routes").hooks);
    const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    const hook = `http://127.0.0.1:${server.address().port}/cashback/cuelinks/hook/${SECRET}`;
    const id = Number(`77${tag}`);
    const c = await click("myntra", "cuelinks");
    // The postback, exactly as it is configured (a GET with our names)...
    const postback = (status) => fetch(`${hook}?${new URLSearchParams({ transaction_id: String(id), sub_id: c, commission: "75.00",
      sale_amount: "1500.00", status, store_name: "Myntra", transaction_date: "2026-12-08", currency: "INR" })}`);
    // ...and the same purchase as the API lists it (id, user_commission).
    const fetchFn = async () => clPage([clRow(id, c, "payable")]);
    const rows = () => db.query(
      `SELECT network_txn_id, commission_paise, cashback_paise, status FROM cashback_txns
        WHERE user_id = $1 AND click_id = $2`, [uid, c]);
    try {
      const first = await (await postback("Pending")).json();
      assert.strictEqual(first.ok, true, JSON.stringify(first));
      let got = await rows();
      assert.deepStrictEqual([got.length, got[0].status, Number(got[0].cashback_paise)], [1, "pending", 7500], "pending cashback after the first postback");
      const reconcile = require("../src/affiliate/reconcile");
      const out = await reconcile.runOnce({ fetchFn });
      assert.strictEqual(out.cuelinks.failed, 0);
      const again = await (await postback("Payable")).json();
      assert.strictEqual(again.id, first.id, "the same row each time");
      got = await rows();
      assert.strictEqual(got.length, 1, `one purchase, ${got.length} rows`);
      assert.deepStrictEqual([got[0].network_txn_id, Number(got[0].commission_paise), Number(got[0].cashback_paise), got[0].status],
        [String(id), 7500, 7500, "confirmed"], "one id, one amount");
      // A postback with no transaction_id is refused; it is not filed under some other field.
      const bare = await fetch(`${hook}?${new URLSearchParams({ id: String(id), sub_id: c, commission: "75", status: "payable", store_name: "Myntra" })}`);
      assert.strictEqual(bare.status, 400);
      // An API row with no id is not recorded either.
      const none = await reconcile.runOnce({ fetchFn: async () => clPage([{ ...clRow(null, c, "payable"), id: null }]) });
      assert.strictEqual(none.cuelinks.failed, 1);
      assert.strictEqual((await rows()).length, 1, "still one row");
    } finally {
      server.close();
    }
  });

  await test("Admitad: approved confirms the cashback, its API rows are read as its postback is, and dollars are refused", async () => {
    env({ ...ALL, CASHBACK: "on", CASHBACK_HOOK_SECRET: SECRET, ADMITAD_CLIENT_ID: "id", ADMITAD_CLIENT_SECRET: "secret" });
    const admitad = require("../src/affiliate/networks/admitad");
    const c = await click("ajio", "admitad");
    const txn = `ADM-${tag}`;
    // The postback first (pending), under our names...
    let r = await service.recordConversion(service.readReport("admitad",
      { transaction_id: txn, subid: c, commission: "45", sale_amount: "900", status: "pending", store: "AJIO", currency: "INR" }));
    assert.strictEqual(r.created, true);
    // ...then the statistics API says approved, under ITS names.
    const fetchFn = async (u) => (/token/.test(String(u))
      ? { ok: true, json: async () => ({ access_token: "t" }) }
      : { ok: true, json: async () => ({ results: [
        { action_id: txn, id: 555, subid: c, payment: "45", cart: "900", status: "approved", advcampaign_name: "AJIO", currency: "INR" },
        { action_id: `${txn}-USD`, subid: c, payment: "5", cart: "60", status: "approved", advcampaign_name: "AJIO", currency: "USD" }] }) });
    const rows = await admitad.pull({ since: Date.now() - 86_400_000, fetchFn });
    assert.deepStrictEqual(Object.keys(rows[0]).sort(),
      ["commission", "currency", "date", "sale_amount", "status", "store", "subid", "transaction_id"]);
    const out = await require("../src/affiliate/reconcile").runOnce({ fetchFn });
    assert.strictEqual(out.admitad.recorded, 1, "the approval moved the one row on");
    assert.strictEqual(out.admitad.failed, 1, "the dollar purchase was refused");
    const got = await db.query("SELECT network_txn_id, status, commission_paise FROM cashback_txns WHERE click_id = $1", [c]);
    assert.strictEqual(got.length, 1);
    assert.deepStrictEqual([got[0].network_txn_id, got[0].status, Number(got[0].commission_paise)], [txn, "confirmed", 4500]);
    await assert.rejects(service.recordConversion(service.readReport("admitad",
      { transaction_id: `${txn}-EUR`, subid: c, commission: "9", status: "approved", currency: "eur" })), /only INR/);
    // The alert is written off the report's path: give it a moment.
    let alert = null;
    for (let i = 0; i < 20 && !alert; i++) {
      await new Promise((r) => setTimeout(r, 50));
      alert = await db.one("SELECT summary FROM developer_feedback WHERE summary LIKE 'A purchase was reported in%' ORDER BY id DESC LIMIT 1");
    }
    assert.ok(alert, "the admin inbox was told");
    assert.match(alert.summary, /in (USD|EUR), not INR/);
  });

  await test("admin stats: clicks, purchases and commission per network and partner; settings by name only", async () => {
    env({ ...ALL, CASHBACK: "on" });
    const app = express();
    app.use("/c", require("../src/cashback/admin"));
    const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    try {
      const j = await (await fetch(`http://127.0.0.1:${server.address().port}/c/stats?days=1`)).json();
      const ad = j.byNetwork.find((x) => x.network === "admitad");
      assert.ok(ad.clicks >= 1 && ad.purchases >= 1 && ad.commissionPaise >= 4500, JSON.stringify(ad));
      assert.ok(j.byPartner.some((x) => x.merchant === "ajio" && x.network === "admitad"));
      const cl = j.networks.find((x) => x.id === "cuelinks");
      assert.strictEqual(cl.configured, true);
      assert.deepStrictEqual(cl.settings.map((x) => x.name), ["CUELINKS_CID", "CUELINKS_API_KEY"]);
      assert.ok(!JSON.stringify(j).includes("777"), "no setting's value is ever shown");
      assert.strictEqual(j.amazonMode, "off");
    } finally {
      server.close();
    }
  });

  await test("before paying: a UPI ID another account used and a brand-new account are flagged, never refused", async () => {
    env({ ...ALL, CASHBACK: "on" });
    const other = Number((await db.one(
      `INSERT INTO users (email, name, persona, profession, created_at) VALUES ($1,'Other','personal','',$2) RETURNING id`,
      [`net2-${tag}@example.test`, Date.now()])).id);
    const upi = `shared${tag}@okaxis`;
    await db.run(`INSERT INTO cashback_payouts (user_id, amount_paise, upi_id, status, requested_at) VALUES ($1, 5000, $2, 'paid', $3)`,
      [other, upi, Date.now()]);
    const risk = await service.payoutRisk({ userId: uid, upiId: upi.toUpperCase(), amountPaise: 5000 });
    assert.deepStrictEqual(risk.sharedUpi, [other]);
    assert.ok(risk.flags.some((f) => /UPI also used by 1 other account/.test(f)));
    assert.ok(risk.flags.includes("account under 7 days old"));
    const clean = await service.payoutRisk({ userId: uid, upiId: `solo${tag}@okaxis`, amountPaise: 5000 });
    assert.deepStrictEqual(clean.sharedUpi, []);
  });

  await test("the offer-picture allowance counts today's pictures on disk, so a restart does not reset it", () => {
    const fs = require("fs");
    const path = require("path");
    const os = require("os");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "img-count-"));
    process.env.DATA_DIR = dir;
    delete require.cache[require.resolve("../src/offers/images")];
    const images = require("../src/offers/images");
    fs.mkdirSync(images.DIR, { recursive: true });
    for (const n of ["a", "b", "c"]) fs.writeFileSync(path.join(images.DIR, `${n}.jpg`), "x");
    const old = path.join(images.DIR, "old.jpg");
    fs.writeFileSync(old, "x");
    fs.utimesSync(old, new Date(Date.now() - 3 * 86_400_000), new Date(Date.now() - 3 * 86_400_000));
    assert.strictEqual(images._countToday(), 3);
  });

  console.log(`\n${passed} passed`);
  await db.pool?.end?.().catch(() => {});
  process.exit(process.exitCode || 0);
})();
