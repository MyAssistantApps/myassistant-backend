/**
 * COST CONTROLS (cost plan 2026-12-17, strategy/02_cost_optimization.md).
 * Pure checks, no database and no paid API: the meter's prices, the image
 * provider order and quality, the search and flight caches, the lean tool
 * set, the Live caps, and the credit-price override.
 */
// Nothing here may reach a provider or a database.
delete process.env.OPENAI_API_KEY;
delete process.env.SERPAPI_KEY;
delete process.env.FAL_KEY;
process.env.DATABASE_URL = "postgres://none:none@127.0.0.1:1/none";

const assert = require("assert");
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log("  ok  " + name);
  } catch (e) {
    failed++;
    console.log("  FAIL " + name + "\n       " + (e && e.stack ? e.stack.split("\n").slice(0, 3).join("\n       ") : e));
  }
}
function withEnv(vars, fn) {
  const old = {};
  for (const k of Object.keys(vars)) {
    old[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k];
  }
  const restore = () => { for (const k of Object.keys(old)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } };
  try {
    const r = fn();
    if (r && typeof r.then === "function") return r.finally(restore);
    restore();
    return r;
  } catch (e) { restore(); throw e; }
}

(async () => {
  console.log("cost controls");

  await test("meter: gpt-realtime-2.1 text out $24, mini its own, the original $16", () => {
    const spend = require("../src/ops/spend");
    const one = (model) => spend.liveTurnCost({ model, usage: { textOut: 1_000_000 } }).usd;
    // capped per turn at 0.5, so measure on 10k tokens instead
    const tenK = (model) => spend.liveTurnCost({ model, usage: { textOut: 10_000 } }).usd;
    assert.strictEqual(Math.round(tenK("gpt-realtime-2.1") * 1e4) / 1e4, 0.24);
    assert.strictEqual(Math.round(tenK("gpt-realtime") * 1e4) / 1e4, 0.16);
    assert.strictEqual(Math.round(tenK("gpt-realtime-2025-08-28") * 1e4) / 1e4, 0.16);
    assert.strictEqual(Math.round(tenK("gpt-realtime-mini") * 1e5) / 1e5, 0.024);
    assert.ok(one("gpt-realtime-2.1") <= 0.5, "one turn is still capped");
  });

  await test("meter: Live audio is priced by the model (mini $20 out, 2.1 $64 out)", () => {
    const spend = require("../src/ops/spend");
    const a = (model) => spend.liveTurnCost({ model, usage: { audioOut: 1000 } }).usd;
    assert.strictEqual(Math.round(a("gpt-realtime-2.1") * 1e3), 64);
    assert.strictEqual(Math.round(a("gpt-realtime-mini") * 1e3), 20);
  });

  await test("meter: gpt-image-2 output $30 per 1M, not $40", () => {
    const spend = require("../src/ops/spend");
    assert.strictEqual(spend.tokenCost("gpt-image-2", { output: 1_000_000 }), 30);
    assert.strictEqual(spend.tokenCost("gpt-image-2", { input: 1_000_000 }), 5);
  });

  await test("credits: picture and call minute at or above cost; CREDIT_PRICES overrides known keys only", () => {
    const billing = require("../src/billing/service");
    const usdPerCredit = 0.0285 / 90;
    assert.ok(billing.DEFAULTS.prices.image * usdPerCredit >= 0.213, "a high gpt-image-2 picture");
    assert.ok(billing.DEFAULTS.prices.image_medium * usdPerCredit >= 0.055, "a medium one");
    assert.ok(billing.DEFAULTS.prices.call_minute * usdPerCredit >= 0.10, "a Bolna minute");
    assert.strictEqual(billing.DEFAULTS.plans.find((p) => p.id === "free").freeDaily, 50, "free allowance unchanged");
    withEnv({ CREDIT_PRICES: '{"image": 900, "nonsense": 5, "call_minute": -1}' }, () => {
      assert.deepStrictEqual(billing.envPrices(), { image: 900 });
    });
    withEnv({ CREDIT_PRICES: "not json" }, () => assert.deepStrictEqual(billing.envPrices(), {}));
  });

  await test("images: default order unchanged; IMAGE_CHEAP_FIRST puts fal first for photos, openai at medium for words", () => {
    const ig = require("../src/services/imagegen");
    const fal = require("../src/services/fal");
    const openai = require("../src/services/ai/openai");
    // Pretend every provider is available, to read the order alone.
    const saved = { falReady: fal.falReady, coolingDown: fal.coolingDown, ready: openai.ready };
    fal.falReady = () => true; fal.coolingDown = () => false; openai.ready = () => true;
    try {
      withEnv({ CF_ACCOUNT_ID: "x", CF_API_TOKEN: "y", IMAGE_PROVIDER_ORDER: undefined, IMAGE_CHEAP_FIRST: undefined,
        IMAGE_PROVIDER_ORDER_PHOTO: undefined, IMAGE_PROVIDER_ORDER_TEXT: undefined, OPENAI_IMAGE_QUALITY: undefined,
        OPENAI_IMAGE_QUALITY_TEXT: undefined, OPENAI_IMAGE_QUALITY_PHOTO: undefined }, () => {
        assert.strictEqual(ig.providerOrder("photo")[0], "openai");
        assert.strictEqual(ig.openaiQualityFor("text"), undefined, "openai.js default (high)");
        process.env.IMAGE_CHEAP_FIRST = "on";
        assert.strictEqual(ig.providerOrder("photo")[0], "fal-zimage");
        assert.strictEqual(ig.providerOrder("background")[0], "fal-zimage");
        assert.strictEqual(ig.providerOrder("text")[0], "openai");
        assert.strictEqual(ig.openaiQualityFor("text"), "medium");
        process.env.OPENAI_IMAGE_QUALITY_TEXT = "low";
        assert.strictEqual(ig.openaiQualityFor("text"), "low");
        process.env.IMAGE_PROVIDER_ORDER_TEXT = "fal-qwen,openai";
        assert.deepStrictEqual(ig.providerOrder("text"), ["fal-qwen", "openai"]);
        process.env.IMAGE_PROVIDER_ORDER = "cf-klein";
        assert.deepStrictEqual(ig.providerOrder("photo"), ["cf-klein"], "the global list beats the preset");
      });
    } finally {
      Object.assign(fal, { falReady: saved.falReady, coolingDown: saved.coolingDown });
      openai.ready = saved.ready;
    }
  });

  await test("search cache: old lifetimes by default; slow-live and evergreen longer", () => {
    const c = require("../src/tools/searchCache");
    withEnv({ SEARCH_CACHE_SLOW_LIVE_MIN: undefined, SEARCH_CACHE_EVERGREEN_HOURS: undefined,
      SEARCH_CACHE_LIVE_MIN: undefined, SEARCH_CACHE_STABLE_HOURS: undefined }, () => {
      assert.strictEqual(c.ttlFor(true), c.LIVE_TTL_MS);
      assert.strictEqual(c.ttlFor(false), c.STABLE_TTL_MS);
      assert.strictEqual(c.ttlFor(true, "cricket score now"), 20 * 60_000);
      assert.strictEqual(c.ttlFor(true, "gold rate in Bangalore today"), 180 * 60_000);
      assert.strictEqual(c.ttlFor(true, "petrol price now"), 20 * 60_000, "a 'now' stays short");
      assert.strictEqual(c.ttlFor(false, "boiling point of water"), 72 * 3_600_000);
      assert.strictEqual(c.ttlFor(false, "who won the election in Bihar"), 24 * 3_600_000);
      assert.strictEqual(c.ttlFor(false, "who is the CEO of Infosys"), 24 * 3_600_000);
      process.env.SEARCH_CACHE_EVERGREEN_HOURS = "168";
      assert.strictEqual(c.ttlFor(false, "boiling point of water"), 168 * 3_600_000);
    });
  });

  await test("flights: a repeat within the TTL is not searched again; failures are not cached", async () => {
    const f = require("../src/tools/flights");
    let calls = 0;
    const orig = f.BACKENDS.serpapi;
    f.BACKENDS.serpapi = async () => { calls++; if (calls === 3) throw new Error("boom"); return [{ flight: "6E 1", departure: "2027-01-05T06:00", stops: 0, price: "INR 4000" }]; };
    try {
      await withEnv({ SERPAPI_KEY: "test", FLIGHTS_CACHE_TTL_MIN: undefined }, async () => {
        f._flightCache.clear();
        const a = await f.search({ from: "BLR", to: "DEL", date: "2027-01-05" });
        const b = await f.search({ from: "Bangalore", to: "Delhi", date: "2027-01-05" });
        assert.ok(a.ok && b.ok);
        assert.strictEqual(calls, 1, "the same route and day once");
        await f.search({ from: "BLR", to: "BOM", date: "2027-01-05" });
        assert.strictEqual(calls, 2);
        const c = await f.search({ from: "BLR", to: "MAA", date: "2027-01-05" });
        assert.strictEqual(c.ok, false);
        await f.search({ from: "BLR", to: "MAA", date: "2027-01-05" });
        assert.strictEqual(calls, 4, "a failure was not cached");
        process.env.FLIGHTS_CACHE_TTL_MIN = "0";
        await f.search({ from: "BLR", to: "DEL", date: "2027-01-05" });
        assert.strictEqual(calls, 5, "0 turns the cache off");
      });
    } finally {
      f.BACKENDS.serpapi = orig;
      f._flightCache.clear();
    }
  });

  await test("tools: lean mode off by default; on, a hello gets ~13 tools and 'order biryani' still reaches its tool", () => {
    const rel = require("../src/tools/relevance");
    const registry = require("../src/tools/registry");
    if (!registry.list().length) require("../src/tools/builtins").registerBuiltins();
    const all = registry.list();
    assert.ok(all.length > 100, `the catalogue: ${all.length}`);
    withEnv({ TOOLS_LEAN: undefined, TOOLS_PHONE_MAX: undefined }, () => {
      assert.strictEqual(rel.phoneMax(), rel.PHONE_MAX);
      const hello = rel.selectForPhone(all, "hello", { sessionId: "cost-a" });
      for (const n of rel.CORE) if (all.some((t) => t.name === n)) assert.ok(hello.includes(n), n);
      process.env.TOOLS_LEAN = "on";
      assert.strictEqual(rel.phoneMax(), 15);
      const lean = rel.selectForPhone(all, "hello", { sessionId: "cost-b" });
      assert.ok(lean.length <= 15, `lean hello offered ${lean.length}`);
      assert.ok(lean.includes("web_search") && lean.includes("create_reminder"));
      const food = rel.selectForPhone(all, "order biryani from swiggy", { sessionId: "cost-c" });
      assert.ok(food.length <= 15);
      assert.ok(food.some((n) => /food|order|swiggy/.test(n)), "a food tool: " + food.join(","));
      const missed = rel.selectForPhone(all, "any missed calls?", { sessionId: "cost-d" });
      if (all.some((t) => t.name === "phone_calls")) assert.ok(missed.includes("phone_calls"), "pinned");
      const list = rel.selectForPhone(all, "add milk to my shopping list", { sessionId: "cost-e" });
      if (all.some((t) => t.name === "shopping_list_add")) assert.ok(list.includes("shopping_list_add"));
      // the follow-up carries the thread, not the lean core
      const yes = rel.selectForPhone(all, "yes do it", { sessionId: "cost-c" });
      assert.ok(yes.some((n) => /food|order|swiggy/.test(n)), "carried: " + yes.join(","));
    });
  });

  await test("live: replies capped at 1,500 tokens; session cap 600 s by default, configurable", () => {
    withEnv({ OPENAI_RT_MAX_OUTPUT_TOKENS: undefined, AI_LIVE_SESSION_MAX_SEC: undefined }, () => {
      const src = require("fs").readFileSync(require.resolve("../src/services/ai/openai"), "utf8");
      assert.ok(/OPENAI_RT_MAX_OUTPUT_TOKENS", "1500"/.test(src));
      const cfg = require("../src/ai/config");
      assert.strictEqual(cfg.liveSessionMaxSec(), 600);
      process.env.AI_LIVE_SESSION_MAX_SEC = "0";
      assert.strictEqual(cfg.liveSessionMaxSec(), 0);
      process.env.AI_LIVE_SESSION_MAX_SEC = "5";
      assert.strictEqual(cfg.liveSessionMaxSec(), 60);
      process.env.AI_LIVE_SESSION_MAX_SEC = "900";
      assert.strictEqual(cfg.liveSessionMaxSec(), 900);
    });
  });

  await test("trial: phone required and no Live voice by default; both flags switch back", () => {
    const g = require("../src/billing/growth");
    withEnv({ TRIAL_REQUIRE_PHONE: undefined, TRIAL_LIVE_VOICE: undefined }, () => {
      assert.strictEqual(g.trialNeedsPhone(), true);
      assert.strictEqual(g.trialHasLive(), false);
      process.env.TRIAL_REQUIRE_PHONE = "off";
      process.env.TRIAL_LIVE_VOICE = "on";
      assert.strictEqual(g.trialNeedsPhone(), false);
      assert.strictEqual(g.trialHasLive(), true);
    });
  });

  console.log(failed ? `\n${failed} failed` : "\nall passed");
  process.exit(failed ? 1 : 0);
})();
