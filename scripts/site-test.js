/**
 * WEBSITE TESTS — `npm run test:site`. No database, no network.
 *
 * The public website (src/site) is served at the root of the API host, so
 * these check it serves its pages, leaves everything else to the API (JSON
 * 404 stays JSON), and that no page links to a file or page that is not there.
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const http = require("http");
const express = require("express");
const { router, PAGES, DIR } = require("../src/site/routes");

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1; }
}

function get(port, p) {
  return new Promise((resolve, reject) => {
    http.get({ port, path: p }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => resolve({ status: res.statusCode, type: res.headers["content-type"] || "", body }));
    }).on("error", reject);
  });
}

(async () => {
  const app = express();
  app.use(router);
  app.use((_req, res) => res.status(404).json({ error: "not found" }));
  const server = app.listen(0);
  const port = server.address().port;

  console.log("\nwebsite");

  for (const p of PAGES) {
    await test(`serves ${p} as HTML with a title and the legal links`, async () => {
      const r = await get(port, p);
      assert.strictEqual(r.status, 200);
      assert.match(r.type, /text\/html/);
      assert.match(r.body, /<title>[^<]+MyAssistant|<title>MyAssistant/);
      for (const l of ["/legal/privacy", "/legal/terms", "/legal/affiliate-disclosure", "/legal/delete-account", "/contact"]) {
        assert.ok(r.body.includes(`href="${l}"`), `missing link ${l}`);
      }
      assert.ok(r.body.includes("As an Amazon Associate"), "affiliate disclosure missing");
    });
  }

  // Cuelinks verifies the channel by reading this tag from the home page's
  // head (publisher account 289243, 2026-12-08).
  await test("the home page carries the Cuelinks verification tag in its head", async () => {
    const r = await get(port, "/");
    const head = r.body.slice(0, r.body.indexOf("</head>"));
    assert.ok(head.includes('<meta name="cuelinks-verification" content="VERIFY-CL-WKOKSTBG">'), "the tag is missing from <head>");
  });

  await test("unknown paths fall through to the API's JSON 404", async () => {
    for (const p of ["/nope", "/contacts", "/health-x"]) {
      const r = await get(port, p);
      assert.strictEqual(r.status, 404);
      assert.match(r.type, /json/);
    }
  });

  await test("every local link and asset on every page exists", async () => {
    const pages = fs.readdirSync(DIR).filter((f) => f.endsWith(".html"));
    const known = new Set(PAGES.concat(["/legal/privacy", "/legal/terms", "/legal/affiliate-disclosure", "/legal/delete-account"]));
    for (const f of pages) {
      const html = fs.readFileSync(path.join(DIR, f), "utf8");
      for (const [, url] of html.matchAll(/(?:href|src)="(\/[^"#?]*)/g)) {
        if (known.has(url)) continue;
        assert.ok(fs.existsSync(path.join(DIR, url)), `${f} links to missing ${url}`);
      }
      for (const [, id] of html.matchAll(/href="\/?#([\w-]+)"/g)) {
        const index = fs.readFileSync(path.join(DIR, "index.html"), "utf8");
        const target = html.includes(`href="#${id}"`) ? html : index;
        assert.ok(target.includes(`id="${id}"`), `${f} links to missing section #${id}`);
      }
    }
  });

  await test("no assistant name is hard-coded and no inline scripts (CSP)", async () => {
    for (const f of fs.readdirSync(DIR).filter((x) => x.endsWith(".html"))) {
      const html = fs.readFileSync(path.join(DIR, f), "utf8");
      assert.ok(!/\b(Aira|Maya|Hari)\b/.test(html), `${f} names an assistant`);
      const inline = [...html.matchAll(/<script(?![^>]*\bsrc=)([^>]*)>/g)].filter((m) => !/ld\+json/.test(m[1]));
      assert.strictEqual(inline.length, 0, `${f} has an inline script, which helmet's CSP blocks`);
    }
  });

  server.close();
  console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}\n`);
})();
