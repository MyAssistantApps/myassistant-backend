/**
 * A PHOTO OF THE THING ITSELF on every offer card (owner, 2026-12-07: "I
 * would like to see an actual image of a shoe ... even for a 1.5 ton AC").
 *
 * Automatic and shared: the first time anyone's interest names an item
 * ("running shoes"), a clean studio product photo of it is made once
 * (services/imagegen, keyed providers only: the keyless one stamps its name
 * on the picture), saved under
 * DATA_DIR/offer-images and reused for every user who wants the same item.
 * Until it exists the card shows without a photo; the next load has it.
 *
 * Nothing personal is in a photo or its address: the file name is a hash
 * of the item's words, and the picture is of the item alone (no people, no
 * logo, no text). The app marks it as a representative image.
 *
 * Bounded: one picture at a time, at most OFFER_IMAGES_PER_DAY (default
 * 150) new pictures a day, and an item that failed is tried again after an
 * hour, not on every load.
 *
 * THE PICTURES SHIP WITH THE SERVER, AND THE SERVER MAKES NONE (owner,
 * 2026-12-08, the day For You went live: "the smartwatch is not loading,
 * nothing is loading ... don't let the server generate"). Made on demand,
 * the first people to open For You saw blank cards, and the live server
 * stalled after six pictures. Every starter card's picture is now a file in
 * src/offers/photos/ (named by the same key), there from the first request
 * on any server, with nothing to wait for and nothing to pay for. Making
 * pictures at run time is OFF unless OFFER_IMAGE_GEN=on; a card whose item
 * has no picture shows its coloured tile, as before. A picture made at run
 * time, when that is on, still wins over the bundled one.
 */
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, "..", "..", "data"), "offer-images");
/** The pictures that ship with the server (see above). */
const BUNDLED = path.join(__dirname, "photos");
/** A test put its own picture maker in (see _setGenerate). */
let stubbed = false;
const PATH_PREFIX = "/offer-img/";
const RETRY_MS = 60 * 60_000;

function perDay() {
  const n = Number(process.env.OFFER_IMAGES_PER_DAY);
  return Number.isFinite(n) && n >= 0 ? n : 150;
}

function norm(item) {
  return String(item || "").toLowerCase().replace(/[^a-z0-9.]+/g, " ").trim().slice(0, 80);
}

/**
 * The file name for an item of a topic: a hash, so nothing readable.
 * Men's ("m") and women's ("f") pictures have keys of their own, so a
 * men's card can never be given a women's picture, or the reverse; a
 * picture for anyone ("u") keeps the original key.
 */
function keyOf(item, topic = "", g = "u") {
  const n = norm(item);
  if (!n) return "";
  const who = g === "m" || g === "f" ? `${g}|` : "";
  return crypto.createHash("sha1").update(`${who}${topic}|${n}`).digest("hex").slice(0, 24);
}

function fileOf(key) {
  return path.join(DIR, `${key}.jpg`);
}

/** The picture to serve for a key: shipped, else made here; null when neither. */
function existing(key) {
  if (!/^[a-f0-9]{24}$/.test(String(key))) return null;
  // The shipped picture first: each one was looked at and is pinned to its
  // item (photos/photos.json). One made here earlier never replaces it.
  // A picture made on the server is served only where making them is on
  // (OFFER_IMAGE_GEN=on, or a test's maker): otherwise the ones a server
  // made in the past are ignored, never shown (owner, 2026-12-09).
  const made = genOn() || stubbed ? [fileOf(key)] : [];
  for (const f of [path.join(BUNDLED, `${key}.jpg`), ...made]) {
    try {
      if (fs.existsSync(f)) return f;
    } catch (_) { /* not there */ }
  }
  return null;
}

/** Making pictures at run time: off unless OFFER_IMAGE_GEN=on. */
function genOn() {
  return String(process.env.OFFER_IMAGE_GEN || "").trim().toLowerCase() === "on";
}

/** Said in every men's or women's picture's description. */
const FOR_WHOM = {
  m: " It is a men's product, styled and sized for men.",
  f: " It is a women's product, styled and sized for women.",
};

/** What the picture should show, by kind: a product, a place or a gift. */
function promptFor(item, topic, g = "u") {
  // Readable words for the description ("a pair of men's sneakers"); the
  // file name still comes from the normalised words (keyOf).
  const what = String(item || "").replace(/[^A-Za-z0-9.,:'& -]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120).toLowerCase();
  const who = FOR_WHOM[g] || "";
  if (topic === "travel") {
    return `A beautiful, bright travel photograph of ${what}, a famous scenic view, golden hour, ` +
      "vivid natural colours, no people in focus, no text, no watermark.";
  }
  if (topic === "gifts") {
    return `A premium studio photo of ${what === "gift" ? "a wrapped gift box with a bouquet of flowers" : what}, ` +
      "on a soft pastel seamless background, soft shadow, no text, no logo.";
  }
  if (topic === "movies") {
    return `A cinematic photo of ${what}: a cinema hall with warm lights and a big screen, no text, no logo.`;
  }
  return `A professional e-commerce studio product photograph of ${what}, the product alone, centred, ` +
    "on a clean light grey seamless background with a soft shadow, sharp focus, true colours, " +
    "no people, no hands, no text, no logo, no brand name, no watermark." + who;
}

const failedAt = new Map();
const queue = [];
const queued = new Set();
let running = false;
let day = "";
let madeToday = 0;

function today() {
  return new Date().toISOString().slice(0, 10);
}

/** The picture's path for an item, or "" when there is none yet. */
function pathFor(item, topic = "", g = "u") {
  const key = keyOf(item, topic, g);
  if (!key) return "";
  return existing(key) ? `${PATH_PREFIX}${key}.jpg` : "";
}

/**
 * Pictures are made only where a keyed image provider exists (OpenAI on
 * live and dev), or a test stubbed the maker: CI and local runs never
 * reach out to the keyless one in the background.
 */
function canMake() {
  if (stubbed) return true;
  if (!genOn()) return false;
  try {
    return require("../services/imagegen").providerOrder("photo").length > 0;
  } catch (_) {
    return false;
  }
}

/** Asks for a picture to be made, in the background, if there is none. */
function want(item, topic = "", g = "u") {
  if (!canMake()) return false;
  const key = keyOf(item, topic, g);
  if (!key || queued.has(key) || pathFor(item, topic, g)) return false;
  if (Date.now() - (failedAt.get(key) || 0) < RETRY_MS) return false;
  queued.add(key);
  queue.push({ key, item, topic, g });
  // The card's photo is made once for everyone, whoever's request first
  // wanted it: the server's own work (ops/spend.js background), so it is
  // never refused because THAT person is on the Free plan.
  setImmediate(() => require("../ops/spend").background(drain));
  return true;
}

/**
 * OpenAI directly, with time to finish: a product photo takes longer than
 * the general image tool's 40 s turn (every one timed out there). Medium
 * quality is plenty for a card and a fraction of the cost of high; the
 * result is scaled to 720 px JPEG. Other keyed providers when OpenAI is
 * unavailable; never the watermarked keyless one. Test seam: stubbed.
 */
let generate = async (prompt) => {
  const openai = require("../services/ai/openai");
  if (openai.ready()) {
    try {
      const img = await openai.imageGenerate(prompt, { width: 1024, height: 1024, quality: "medium", timeoutMs: 150_000 });
      const done = await require("../services/imagePost").finish(img, { width: 720, height: 720 });
      return { ...img, buffer: done.buffer, mime: done.mime };
    } catch (e) {
      console.warn("offer image openai:", e.message);
    }
  }
  return require("../services/imagegen").generateImage(prompt, {
    aspect: "square", purpose: "photo", target: { width: 720, height: 720 }, keyless: false,
  });
};

function countToday() {
  try {
    const start = Date.parse(`${today()}T00:00:00Z`);
    return fs.readdirSync(DIR).filter((f) => f.endsWith(".jpg"))
      .filter((f) => fs.statSync(path.join(DIR, f)).mtimeMs >= start).length;
  } catch (_) {
    return 0;
  }
}

async function drain() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      // The day's count starts from the pictures already on disk today, so
      // a restart does not hand out a fresh allowance (readiness review).
      if (day !== today()) { day = today(); madeToday = countToday(); }
      if (madeToday >= perDay()) { queue.length = 0; queued.clear(); break; }
      const job = queue.shift();
      try {
        const out = await generate(promptFor(job.item, job.topic, job.g));
        if (!out || !out.buffer || !out.buffer.length) throw new Error("no picture");
        fs.mkdirSync(DIR, { recursive: true });
        const tmp = `${fileOf(job.key)}.tmp`;
        fs.writeFileSync(tmp, out.buffer);
        fs.renameSync(tmp, fileOf(job.key));
        madeToday++;
      } catch (e) {
        failedAt.set(job.key, Date.now());
        console.warn("offer image:", e.message);
      } finally {
        queued.delete(job.key);
      }
    }
  } finally {
    running = false;
  }
}

/** GET /offer-img/<key>.jpg — public: the pictures hold nothing personal. */
function router() {
  const r = require("express").Router();
  r.get("/:file", (req, res) => {
    const m = /^([a-f0-9]{24})\.jpg$/.exec(String(req.params.file));
    if (!m) return res.status(404).end();
    const f = existing(m[1]);
    if (!f) return res.status(404).end();
    res.set("Cache-Control", "public, max-age=604800, immutable");
    res.type("jpg").sendFile(f);
  });
  return r;
}

module.exports = {
  _existing: existing,
  keyOf, pathFor, want, promptFor, router, drain, DIR, BUNDLED, PATH_PREFIX, genOn,
  /** A test has put its own picture maker in. */
  stubbed: () => stubbed,
  _setGenerate: (fn) => { generate = fn; stubbed = true; },
  _stubbedIs: (v) => { stubbed = Boolean(v); },
  /** Tests: resolves once nothing is queued or being made. */
  _idle: async () => { while (running || queue.length) await new Promise((r) => setTimeout(r, 5)); },
  _reset: () => { failedAt.clear(); queue.length = 0; queued.clear(); madeToday = 0; day = ""; },
  _countToday: countToday,
};
