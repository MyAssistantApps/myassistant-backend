/**
 * CI SMOKE TEST — boots the REAL server against the CI Postgres and
 * proves the deployable artifact actually starts and serves.
 *
 * Replaces the old tests/ e2e suite, which was deleted in c172da9 while
 * package.json kept pointing at it — every CI run since died on a missing
 * file. A boot + endpoint check is the honest floor: it catches broken
 * requires, bad SQL at init, route-mount crashes and auth-guard mistakes.
 *
 * Checks:
 *   1. server starts and /health answers ok:true
 *   2. public legal pages render (Play Store links must never 500)
 *   3. an authed route without credentials is REFUSED (401/400, not 200)
 */
process.env.PORT = process.env.PORT || "3999";
process.env.JWT_SECRET =
  process.env.JWT_SECRET || "ci-smoke-secret-0123456789abcdefghijklmnopqrstuv";
process.env.NODE_ENV = "test";
// CI has no real keys; boot must not depend on them.
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || "ci-dummy-key";
// Set so the metrics guard is exercised.
process.env.METRICS_TOKEN = "smoke-metrics-token";

const BASE = `http://localhost:${process.env.PORT}`;

async function get(path) {
  const r = await fetch(BASE + path, { signal: AbortSignal.timeout(8000) });
  return { status: r.status, text: await r.text() };
}

async function waitForBoot() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await get("/health");
      if (r.status === 200 && JSON.parse(r.text).ok === true) return;
    } catch (_) {}
    await new Promise((res) => setTimeout(res, 500));
  }
  throw new Error("server did not become healthy within 20s");
}

(async () => {
  require("../src/server");
  await waitForBoot();
  console.log("✓ server boots, /health ok");

  for (const p of ["/legal/privacy", "/legal/terms", "/legal/delete-account"]) {
    const r = await get(p);
    if (r.status !== 200 || !/<h1>/.test(r.text)) {
      throw new Error(`${p} → ${r.status} (expected 200 with content)`);
    }
  }
  console.log("✓ legal pages render");

  // The short addresses an affiliate network's reviewer opens (2026-12-08:
  // /privacy answered 401). Public, and the same pages.
  for (const [p, title] of [["/privacy", "Privacy Policy"], ["/terms", "Terms & Conditions"],
    ["/affiliate-disclosure", "Affiliate Disclosure"], ["/disclosure", "Affiliate Disclosure"],
    ["/legal/affiliate-disclosure", "Affiliate Disclosure"]]) {
    const r = await get(p);
    if (r.status !== 200 || !r.text.includes(`<h1>${title}</h1>`)) {
      throw new Error(`${p} → ${r.status} (expected the public ${title} page)`);
    }
  }
  const disclosure = (await get("/affiliate-disclosure")).text;
  if (!/may pay us a commission/.test(disclosure) || !/do not receive your name/.test(disclosure)) {
    throw new Error("the affiliate disclosure does not say what it must");
  }
  if (/Amazon Associate/.test(disclosure) && String(process.env.AMAZON_MODE || "off") !== "commission") {
    throw new Error("the Amazon Associates sentence is shown while Amazon links carry no tag");
  }
  // ...while the signed-in app's privacy API under the same path stays closed.
  for (const p of ["/privacy/export", "/privacy/prefs"]) {
    const r = await get(p);
    if (r.status !== 401) throw new Error(`${p} → ${r.status} without credentials (expected 401)`);
  }
  console.log("✓ /privacy, /terms and /affiliate-disclosure are public; the privacy API is not");

  const guarded = await get("/brief");
  if (guarded.status === 200) {
    throw new Error("/brief served without credentials — auth guard broken");
  }
  console.log(`✓ authed route refused without credentials (${guarded.status})`);

  // An exact "/metrics" check once let GET /metrics/ past the token.
  for (const p of ["/metrics", "/metrics/", "/METRICS", "/metrics/agent"]) {
    const r = await get(p);
    if (r.status === 200) throw new Error(`${p} served without the metrics token`);
  }
  const withToken = await fetch(BASE + "/metrics", {
    headers: { authorization: "Bearer smoke-metrics-token" },
    signal: AbortSignal.timeout(8000),
  });
  if (withToken.status !== 200) throw new Error(`/metrics refused its own token (${withToken.status})`);
  console.log("✓ metrics need the token, on every spelling of the path");

  console.log("SMOKE TEST PASSED");
  process.exit(0);
})().catch((e) => {
  console.error("SMOKE TEST FAILED:", e.message);
  process.exit(1);
});
