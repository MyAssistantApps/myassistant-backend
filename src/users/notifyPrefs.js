/**
 * NOTIFICATION SETTINGS (2026-12-14). Which optional notifications a user
 * receives, switched in the app's Settings → Notifications:
 *
 *   GET /profile/notifications          → { topics: [{ id, title, detail, on }], always }
 *   PUT /profile/notifications { id, on } → the same
 *
 * Only the optional ones can be switched off. Reminders, messages, calls,
 * payments and account notices always arrive: they are what the user
 * asked for, or must know.
 *
 * The morning brief keeps its own switch (users.brief_push, also set by
 * voice: "stop the morning notifications"); the others are a list of
 * topics turned off in users.notify_off. services/push.js asks
 * `blocked(token, data)` before sending a push of an optional kind.
 */
const { one, run } = require("../db");

const TOPICS = [
  { id: "brief", title: "Morning Brief", detail: "Your day at a glance, each morning", kinds: ["morning_brief"] },
  { id: "meetings", title: "Before Meetings", detail: "A short brief before a meeting starts", kinds: ["meeting_brief"] },
  { id: "weekly", title: "Weekly Report", detail: "What you got done this week", kinds: ["weekly_report"] },
  { id: "nudges", title: "Suggestions", detail: "Promises to keep and things you may want to do", kinds: ["momentum", "commitment", "winback"] },
  { id: "dates", title: "Birthdays and Anniversaries", detail: "The day before a date you saved", kinds: ["person_date"] },
  { id: "offers", title: "Offers and Cashback", detail: "Cashback earned and offers you may like", kinds: ["cashback"] },
];
const ALWAYS = "Reminders, messages, calls, payments and account notices are always delivered.";
const BY_KIND = new Map(TOPICS.flatMap((t) => t.kinds.map((k) => [k, t.id])));

let migrated = null;
function migrate() {
  if (!migrated) {
    migrated = run("ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_off TEXT NOT NULL DEFAULT ''")
      .catch((e) => { migrated = null; throw e; });
  }
  return migrated;
}

const offList = (v) => String(v || "").split(",").map((s) => s.trim()).filter(Boolean);

/** The topic of a push's data ({ kind } or { type }), or null for one that always goes. */
function topicOf(data) {
  if (!data) return null;
  return BY_KIND.get(String(data.kind || data.type || "")) || null;
}

async function get(userId) {
  await migrate();
  const u = await one("SELECT brief_push, notify_off FROM users WHERE id = $1", [Number(userId)]);
  if (!u) return null;
  const off = new Set(offList(u.notify_off));
  return {
    topics: TOPICS.map((t) => ({
      id: t.id, title: t.title, detail: t.detail,
      on: t.id === "brief" ? Number(u.brief_push) !== 0 : !off.has(t.id),
    })),
    always: ALWAYS,
  };
}

async function set(userId, id, on) {
  if (!TOPICS.some((t) => t.id === id)) {
    const e = new Error("No such notification setting."); e.status = 400; throw e;
  }
  await migrate();
  const uid = Number(userId);
  if (id === "brief") {
    await run("UPDATE users SET brief_push = $2 WHERE id = $1", [uid, on ? 1 : 0]);
  } else {
    const u = await one("SELECT notify_off FROM users WHERE id = $1", [uid]);
    const off = new Set(offList(u && u.notify_off));
    if (on) off.delete(id); else off.add(id);
    await run("UPDATE users SET notify_off = $2 WHERE id = $1", [uid, [...off].sort().join(",")]);
  }
  return get(uid);
}

/**
 * Whether the user who holds [token] turned this push's topic off. Never
 * blocks a push it cannot judge (no topic, no account found, a database
 * error): a missed setting is better than a missed reminder.
 */
async function blocked(token, data) {
  const topic = topicOf(data);
  if (!topic || !token) return false;
  try {
    await migrate();
    const u = await one("SELECT brief_push, notify_off FROM users WHERE fcm_token = $1 LIMIT 1", [String(token)]);
    if (!u) return false;
    if (topic === "brief") return Number(u.brief_push) === 0;
    return offList(u.notify_off).includes(topic);
  } catch (_) {
    return false;
  }
}

module.exports = { TOPICS, ALWAYS, migrate, topicOf, get, set, blocked };
