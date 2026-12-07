/**
 * PERSONALISED OFFERS — consent and "what we know" (owner, 2026-12-06).
 *
 * The owner's four rules, enforced here:
 *  1. ON BY DEFAULT (owner, 2026-12-07: "it should be on by default").
 *     offer_prefs.personal NULL (never changed) counts as on; 0 is off.
 *     Every change and the notice the user saw are written to
 *     consent_events, so a turn-off is honoured and provable.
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

const NOTICE_VERSION = "offers-v2";
const NOTICE_VERSIONS = new Set(["offers-v1", NOTICE_VERSION]);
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
      -- seen_at: the last time it came up (newest interests lead).
      -- hidden: deleted by the user; kept only so it is never learned again.
      ALTER TABLE offer_interests ADD COLUMN IF NOT EXISTS seen_at BIGINT;
      ALTER TABLE offer_interests ADD COLUMN IF NOT EXISTS hidden INTEGER NOT NULL DEFAULT 0;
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

/** personal: true / false; byDefault: true when the user never changed it. */
async function consent(userId) {
  const uid = Number(userId);
  if (!(uid > 0)) return { personal: false, byDefault: false, decidedAt: null };
  await migrate();
  const r = await one(`SELECT personal, decided_at FROM offer_prefs WHERE user_id = $1`, [uid]);
  const set = r && r.personal !== null && r.personal !== undefined;
  return {
    personal: set ? Number(r.personal) === 1 : true,
    byDefault: !set,
    decidedAt: r && r.decided_at ? Number(r.decided_at) : null,
  };
}

/** On unless the user turned it off; an error is treated as off. */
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
    source: ["assistant", "auto"].includes(r.source) ? r.source : "you",
    at: Number(r.seen_at || r.created_at),
  };
}

async function interests(userId) {
  await migrate();
  const rows = await query(
    `SELECT * FROM offer_interests WHERE user_id = $1 AND hidden = 0
      ORDER BY COALESCE(seen_at, created_at) DESC, id DESC LIMIT ${MAX_INTERESTS}`, [Number(userId)]);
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
  const src = ["assistant", "auto"].includes(source) ? source : "you";
  const now = Date.now();
  const dup = await one(
    `SELECT * FROM offer_interests WHERE user_id = $1 AND topic = $2 AND lower(detail) = lower($3)`, [uid, t, d]);
  if (dup) {
    // Deleted by the user: learned again only if they add it themselves.
    if (Number(dup.hidden) === 1) {
      if (src === "auto") throw new InterestError("You removed this interest.");
      await run(`UPDATE offer_interests SET hidden = 0, source = $3, seen_at = $4 WHERE user_id = $1 AND id = $2`,
        [uid, dup.id, src, now]);
    } else {
      await run(`UPDATE offer_interests SET seen_at = $3 WHERE user_id = $1 AND id = $2`, [uid, dup.id, now]);
    }
    return shape({ ...dup, hidden: 0, seen_at: now, source: Number(dup.hidden) === 1 ? src : dup.source });
  }
  const r = await one(
    `INSERT INTO offer_interests (user_id, topic, detail, source, created_at, seen_at) VALUES ($1, $2, $3, $4, $5, $5) RETURNING *`,
    [uid, t, d, src, now]);
  // Keep the newest MAX_INTERESTS shown ones (and as many removed ones).
  await run(
    `DELETE FROM offer_interests WHERE user_id = $1 AND hidden = 0 AND id NOT IN
       (SELECT id FROM offer_interests WHERE user_id = $1 AND hidden = 0
         ORDER BY COALESCE(seen_at, created_at) DESC, id DESC LIMIT ${MAX_INTERESTS})`, [uid]);
  return shape(r);
}

async function removeInterest(userId, id) {
  await migrate();
  // Hidden, not dropped: an interest the user removed is never learned again.
  return (await run(`UPDATE offer_interests SET hidden = 1 WHERE user_id = $1 AND id = $2 AND hidden = 0`,
    [Number(userId), Number(id)])) > 0;
}

async function clearInterests(userId) {
  await migrate();
  return run(`DELETE FROM offer_interests WHERE user_id = $1`, [Number(userId)]);
}

module.exports = {
  migrate, consent, allowed, setConsent, interests, addInterest, removeInterest, clearInterests,
  sensitive, InterestError, TOPICS, NOTICE_VERSION, NOTICE_VERSIONS, SOURCES, MAX_INTERESTS,
};
