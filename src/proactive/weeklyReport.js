/**
 * ─────────────────────────────────────────────────────────────────────────
 *  THE WEEK, FOR A PRACTICE (owner, 2026-12-02). On Monday morning a
 *  doctor or an advocate is told what the assistant did for them last
 *  week: how many appointments or hearings there were, and how many
 *  reminder calls it placed. It is the reason to keep paying for the
 *  Professional plan, said in their own numbers.
 *
 *  Only counts that are in the database are said. Nothing is claimed
 *  about visits "saved": the server does not know who would have missed.
 *  Sent once a week (the kv row is the claim), only to someone who had
 *  appointments or hearings that week, and only with a phone to send to.
 * ─────────────────────────────────────────────────────────────────────────
 */
const { query, one } = require("../db");

const IST = 330 * 60_000;
const DAY = 86_400_000;

/** [start, end) of the India week (Monday to Sunday) before the one [now] is in. */
function lastWeek(now = Date.now()) {
  const local = new Date(now + IST);
  const dow = (local.getUTCDay() + 6) % 7; // Monday = 0
  const thisMonday = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - dow * DAY - IST;
  return { start: thisMonday - 7 * DAY, end: thisMonday, key: new Date(thisMonday + IST).toISOString().slice(0, 10) };
}

/** Monday, 9:00 to 11:59 in India. */
function isSendTime(now = Date.now()) {
  const local = new Date(now + IST);
  return local.getUTCDay() === 1 && local.getUTCHours() >= 9 && local.getUTCHours() < 12;
}

const plural = (n, one_, many) => `${n} ${n === 1 ? one_ : many}`;

/** The sentence for one person, or null when there is nothing to say. */
function words({ appointments = 0, apptCalls = 0, hearings = 0, hearingCalls = 0 }) {
  const parts = [];
  if (appointments) parts.push(plural(appointments, "appointment", "appointments"));
  if (hearings) parts.push(plural(hearings, "hearing", "hearings"));
  if (!parts.length) return null;
  const calls = apptCalls + hearingCalls;
  return `Last week: ${parts.join(" and ")}.` +
    (calls ? ` Your assistant made ${plural(calls, "reminder call", "reminder calls")} for you.` : "");
}

async function counts(start, end) {
  const rows = new Map();
  const add = (uid, k, n) => {
    const r = rows.get(uid) || { appointments: 0, apptCalls: 0, hearings: 0, hearingCalls: 0 };
    r[k] = Number(n); rows.set(uid, r);
  };
  const a = await query(
    `SELECT user_id, COUNT(*)::int AS n, COUNT(*) FILTER (WHERE reminded_at > 0)::int AS called
       FROM clinic_appointments WHERE starts_at >= $1 AND starts_at < $2 AND status <> 'cancelled'
      GROUP BY user_id`, [start, end]).catch(() => []);
  for (const r of a) { add(Number(r.user_id), "appointments", r.n); add(Number(r.user_id), "apptCalls", r.called); }
  const h = await query(
    `SELECT user_id, COUNT(*)::int AS n, COUNT(*) FILTER (WHERE reminded_at > 0)::int AS called
       FROM pro_hearings WHERE at >= $1 AND at < $2 AND status <> 'cancelled'
      GROUP BY user_id`, [start, end]).catch(() => []);
  for (const r of h) { add(Number(r.user_id), "hearings", r.n); add(Number(r.user_id), "hearingCalls", r.called); }
  return rows;
}

/** Sends this week's reports. Returns how many went out. */
async function sweep({ now = Date.now(), send } = {}) {
  if (!isSendTime(now)) return 0;
  const week = lastWeek(now);
  const rows = await counts(week.start, week.end);
  if (!rows.size) return 0;
  const push = send || ((token, title, body, data) => require("../services/push").sendNotification(token, title, body, data));
  let sent = 0;
  for (const [uid, c] of rows) {
    const body = words(c);
    if (!body) continue;
    try {
      const u = await one("SELECT fcm_token FROM users WHERE id = $1", [uid]);
      if (!u || !u.fcm_token) continue;
      // The claim: one report a person a week, whatever overlaps.
      const claimed = await one(
        "INSERT INTO kv (k, v) VALUES ($1,$2) ON CONFLICT (k) DO NOTHING RETURNING k",
        [`brief:${uid}:week-${week.key}`, String(now)]);
      if (!claimed) continue;
      await push(u.fcm_token, "Your Week", body, { type: "weekly_report" });
      sent++;
    } catch (e) {
      console.error(`weekly report (user ${uid}) failed:`, e.message);
    }
  }
  return sent;
}

module.exports = { sweep, words, lastWeek, isSendTime, counts };
