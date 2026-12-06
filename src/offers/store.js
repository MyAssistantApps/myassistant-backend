/**
 * PERSONALISED OFFERS — consent and "what we know" (owner, 2026-12-06).
 *
 * The owner's four rules, enforced here:
 *  1. CONSENT SEPARATELY. offer_prefs.personal is NULL (never asked) or
 *     0 until the user turns it on; the choice and the notice they saw are
 *     written to consent_events (DPDP s.6), like "Help improve".
 *  2. DATA STAYS ON OUR SERVER. Interests are matched to offers here; a
 *     network only ever sees the anonymous click id on a tracked link.
 *  3. USERS SEE WHAT WE HOLD. offer_interests is the whole profile: every
 *     row is listed in the app with where it came from, and can be deleted
 *     one by one or all at once.
 *  4. LABELLED. Every offer the server returns carries label "Partner Offer"
 *     (engine.js).
 *
 * Turning consent OFF deletes every interest straight away: withdrawal as
 * easy as giving it, and nothing kept "for later".
 *
 * NEVER STORED for offers (SENSITIVE): health, medicines, religion, caste,
 * politics, sexuality, detailed finances, children. A topic that looks like
 * one is refused, whoever asks.
 */
const { query, one, run, tx } = require("../db");

const NOTICE_VERSION = "offers-v1";
const NOTICE_VERSIONS = new Set([NOTICE_VERSION]);
const SOURCES = new Set(["offers_screen", "settings", "assistant"]);
const MAX_INTERESTS = 60;

/** The topics an interest may be filed under, and the stores they open. */
const TOPICS = {
  fashion: { name: "Fashion", categories: ["Fashion"] },
  beauty: { name: "Beauty and Grooming", categories: ["Beauty"] },
  electronics: { name: "Phones and Electronics", categories: ["Shopping"] },
  home: { name: "Home and Kitchen", categories: ["Shopping"] },
  groceries: { name: "Groceries", categories: ["Food & groceries"] },
  food: { name: "Eating Out and Food Delivery", categories: ["Food & groceries"] },
  travel: { name: "Travel and Stays", categories: ["Travel & stays"] },
  movies: { name: "Movies and Events", categories: ["Movies & events"] },
  gifts: { name: "Gifts", categories: ["Gifts"] },
  books: { name: "Books and Learning", categories: ["Shopping"] },
  sports: { name: "Sports and Fitness", categories: ["Shopping", "Fashion"] },
  vehicles: { name: "Vehicles", categories: ["Shopping"] },
  home_services: { name: "Home Services", categories: ["Home services"] },
};

const SENSITIVE = new RegExp([
  "health", "medic", "medicine", "tablet", "pill", "pharma", "doctor", "hospital", "disease", "diabet", "cancer",
  "pregnan", "fertility", "period", "mental", "depress", "therapy", "hiv", "sexual", "sex\\b", "lgbt", "gay",
  "religio", "hindu", "muslim", "christian", "sikh", "jain", "church", "temple", "mosque", "caste", "dalit",
  "politic", "party", "loan", "debt", "salary", "income", "credit score", "bank balance", "child", "kid", "baby", "school",
].join("|"), "i");

function sensitive(text) {
  return SENSITIVE.test(String(text || ""));
}

let ready = null;
function migrate() {
  if (!ready) {
    ready = run(`
      CREATE TABLE IF NOT EXISTS offer_prefs (
        user_id        INTEGER PRIMARY KEY,
        personal       INTEGER,
        decided_at     BIGINT,
        notice_version TEXT NOT NULL DEFAULT '',
        source         TEXT NOT NULL DEFAULT '',
        updated_at     BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS offer_interests (
        id         BIGSERIAL PRIMARY KEY,
        user_id    INTEGER NOT NULL,
        topic      TEXT NOT NULL,
        detail     TEXT NOT NULL DEFAULT '',
        source     TEXT NOT NULL DEFAULT 'you',
        created_at BIGINT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_offer_interests_user ON offer_interests(user_id, id DESC);
      CREATE TABLE IF NOT EXISTS consent_events (
        id             BIGSERIAL PRIMARY KEY,
        user_id        INTEGER NOT NULL,
        kind           TEXT   NOT NULL,
        value          INTEGER NOT NULL,
        notice_version TEXT   NOT NULL DEFAULT '',
        source         TEXT   NOT NULL DEFAULT '',
        app_build      INTEGER NOT NULL DEFAULT 0,
        created_at     BIGINT NOT NULL
      );
    `).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

/** true / false, or null when never asked. */
async function consent(userId) {
  const uid = Number(userId);
  if (!(uid > 0)) return { personal: null, decidedAt: null };
  await migrate();
  const r = await one(`SELECT personal, decided_at FROM offer_prefs WHERE user_id = $1`, [uid]);
  return {
    personal: r && r.personal !== null && r.personal !== undefined ? Number(r.personal) === 1 : null,
    decidedAt: r && r.decided_at ? Number(r.decided_at) : null,
  };
}

/** Personal offers only on a clear yes; anything else, including an error, is no. */
async function allowed(userId) {
  try {
    return (await consent(userId)).personal === true;
  } catch (_) {
    return false;
  }
}

async function setConsent(userId, on, { source = "offers_screen", noticeVersion = NOTICE_VERSION, appBuild = 0 } = {}) {
  const uid = Number(userId);
  if (!(uid > 0)) throw new Error("bad user id");
  await migrate();
  const now = Date.now();
  let removed = 0;
  await tx(async (c) => {
    await c.query(
      `INSERT INTO offer_prefs (user_id, personal, decided_at, notice_version, source, updated_at)
       VALUES ($1, $2, $3, $4, $5, $3)
       ON CONFLICT (user_id) DO UPDATE SET personal = EXCLUDED.personal, decided_at = EXCLUDED.decided_at,
         notice_version = EXCLUDED.notice_version, source = EXCLUDED.source, updated_at = EXCLUDED.updated_at`,
      [uid, on ? 1 : 0, now, noticeVersion, source]
    );
    await c.query(
      `INSERT INTO consent_events (user_id, kind, value, notice_version, source, app_build, created_at)
       VALUES ($1, 'personal_offers', $2, $3, $4, $5, $6)`,
      [uid, on ? 1 : 0, noticeVersion, source, Math.max(0, Number(appBuild) || 0), now]
    );
    if (!on) {
      const del = await c.query(`DELETE FROM offer_interests WHERE user_id = $1`, [uid]);
      removed = del.rowCount || 0;
    }
  });
  try {
    await require("../audit/log").record(uid, "privacy.personal_offers", on ? "on" : "off");
  } catch (_) { /* the consent event is the proof */ }
  return { ...(await consent(uid)), removed };
}

function shape(r) {
  const t = TOPICS[r.topic];
  return {
    id: Number(r.id),
    topic: r.topic,
    topicName: t ? t.name : r.topic,
    detail: r.detail || "",
    source: r.source === "assistant" ? "assistant" : "you",
    at: Number(r.created_at),
  };
}

async function interests(userId) {
  await migrate();
  const rows = await query(
    `SELECT * FROM offer_interests WHERE user_id = $1 ORDER BY id DESC LIMIT ${MAX_INTERESTS}`, [Number(userId)]);
  return rows.map(shape);
}

class InterestError extends Error {}

/**
 * Saves one interest. Refused without consent, for an unknown topic, or
 * for anything sensitive. A repeat of the same topic and detail is kept once.
 */
async function addInterest(userId, { topic, detail = "", source = "you" }) {
  const uid = Number(userId);
  if (!(await allowed(uid))) throw new InterestError("Turn on Personalised Offers first.");
  const t = String(topic || "").trim().toLowerCase();
  if (!TOPICS[t]) throw new InterestError("That topic is not one we use for offers.");
  const d = String(detail || "").replace(/\s+/g, " ").trim().slice(0, 80);
  if (sensitive(d)) throw new InterestError("We do not use health, religion, money or family details for offers.");
  const src = source === "assistant" ? "assistant" : "you";
  const dup = await one(
    `SELECT * FROM offer_interests WHERE user_id = $1 AND topic = $2 AND lower(detail) = lower($3)`, [uid, t, d]);
  if (dup) return shape(dup);
  const r = await one(
    `INSERT INTO offer_interests (user_id, topic, detail, source, created_at) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [uid, t, d, src, Date.now()]);
  // Keep the newest MAX_INTERESTS.
  await run(
    `DELETE FROM offer_interests WHERE user_id = $1 AND id NOT IN
       (SELECT id FROM offer_interests WHERE user_id = $1 ORDER BY id DESC LIMIT ${MAX_INTERESTS})`, [uid]);
  return shape(r);
}

async function removeInterest(userId, id) {
  await migrate();
  return (await run(`DELETE FROM offer_interests WHERE user_id = $1 AND id = $2`, [Number(userId), Number(id)])) > 0;
}

async function clearInterests(userId) {
  await migrate();
  return run(`DELETE FROM offer_interests WHERE user_id = $1`, [Number(userId)]);
}

module.exports = {
  migrate, consent, allowed, setConsent, interests, addInterest, removeInterest, clearInterests,
  sensitive, InterestError, TOPICS, NOTICE_VERSION, NOTICE_VERSIONS, SOURCES, MAX_INTERESTS,
};
