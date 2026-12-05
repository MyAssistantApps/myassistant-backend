/**
 * URGENT ALERTS THAT ESCALATE (owner, 2026-11-21).
 *
 * An urgent alert from a contact rings the host's phone with a short,
 * pleasant chime and a lock-screen notification "Urgent from <name>".
 * Owner, 2026-12-05: exactly two rings, no siren:
 *
 *   0:00   ring 1                     (channel hari_emergency, the chime)
 *   5:00   ring 2, only if not seen   (same channel, same chime)
 *   10:00  no ring: the alert closes and the caller is told it was not seen
 *
 * "Seen" = the host taps the alert (POST /connect/urgent/ack) or reads the
 * message in their inbox (POST /messages/read with its id). The caller is
 * told once it is seen, or that it was not seen when the alerts stop.
 *
 * The pings are jobs (infra/jobs.js), so they survive a restart.
 */
const { one, query, run } = require("../db");

const MIN = 60_000;
const GAP = Number(process.env.URGENT_FIRST_GAP_MS) || 5 * MIN;
const MAX_PINGS = 2;
const JOB = "connect_urgent_ping";

let migrated = null;
function migrate() {
  if (!migrated) {
    migrated = run(`
      CREATE TABLE IF NOT EXISTS connect_urgent (
        id          BIGSERIAL PRIMARY KEY,
        user_id     INTEGER NOT NULL,     -- the host being alerted
        caller_id   INTEGER NOT NULL,
        message_id  BIGINT,               -- agent_messages row
        text        TEXT NOT NULL DEFAULT '',
        pings       INTEGER NOT NULL DEFAULT 0,
        created_at  BIGINT NOT NULL,
        acked_at    BIGINT,
        ended_at    BIGINT
      );
      CREATE INDEX IF NOT EXISTS idx_connect_urgent_open
        ON connect_urgent(user_id) WHERE acked_at IS NULL AND ended_at IS NULL;
    `).catch((e) => {
      migrated = null;
      throw e;
    });
  }
  return migrated;
}

const firstName = (s) => String(s || "").trim().split(/\s+/)[0] || "";

/** Delay before step n+1, after ping n (1-based). The step after the last ring closes the alert. */
function gapAfter() {
  return GAP;
}

async function ping(alert, host, callerName, n) {
  // Counted as a step even when the phone has no token (it may register later).
  await run(`UPDATE connect_urgent SET pings = pings + 1 WHERE id = $1`, [alert.id]);
  if (!host?.fcm_token) return false;
  const body = String(alert.text || "").replace(/^\[URGENT\]\s*/, "").slice(0, 140);
  const title = n === 1 ? `Urgent from ${callerName}` : `Urgent from ${callerName} (Not Yet Seen)`;
  const r = await require("../services/push").send(host.fcm_token, title, body,
    { kind: "agent_message_urgent", alertId: alert.id, ping: n },
    // Its own tag per ring: a ring that REPLACES the first banner is silent
    // on Android (seen on the owner's phone, 2026-12-05).
    { channelId: "hari_emergency", tag: `urgent-${alert.id}-${n}` });
  return r.ok;
}

/** Starts the escalation for one urgent message. Returns the alert id. */
async function start({ hostId, callerId, messageId, text }) {
  await migrate();
  const row = await one(
    `INSERT INTO connect_urgent (user_id, caller_id, message_id, text, created_at)
     VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [hostId, callerId, messageId || null, String(text || ""), Date.now()]);
  const host = await one(`SELECT id, fcm_token FROM users WHERE id = $1`, [hostId]);
  const caller = await one(`SELECT name FROM users WHERE id = $1`, [callerId]);
  await ping(row, host, firstName(caller?.name) || "Someone", 1).catch(() => false);
  await require("../infra/jobs").enqueue(JOB, { id: Number(row.id), n: 2 },
    { userId: hostId, delayMs: gapAfter(1) });
  return Number(row.id);
}

async function tellCaller(alert, seen) {
  const caller = await one(`SELECT fcm_token FROM users WHERE id = $1`, [alert.caller_id]);
  const host = await one(`SELECT name FROM users WHERE id = $1`, [alert.user_id]);
  if (!caller?.fcm_token) return;
  const who = firstName(host?.name) || "They";
  await require("../services/push").sendNotification(caller.fcm_token,
    seen ? `${who} Has Seen Your Urgent Alert` : `${who} Has Not Seen Your Urgent Alert`,
    seen ? "Your urgent message has been read."
      : `${who} has not opened it after two alerts. Please try calling ${who} directly.`,
    { kind: "urgent_status", alertId: alert.id, seen: seen ? 1 : 0 }).catch(() => false);
}

/** The job: ring 2 (then the closing step scheduled), or the closing step. */
async function onJob(payload) {
  await migrate();
  const alert = await one(`SELECT * FROM connect_urgent WHERE id = $1`, [Number(payload.id)]);
  if (!alert || alert.acked_at || alert.ended_at) return;
  const n = Number(payload.n) || 2;
  if (n > MAX_PINGS) {
    const ended = await one(
      `UPDATE connect_urgent SET ended_at = $2 WHERE id = $1 AND ended_at IS NULL AND acked_at IS NULL RETURNING *`,
      [alert.id, Date.now()]);
    if (ended) await tellCaller(ended, false);
    return;
  }
  const host = await one(`SELECT id, fcm_token FROM users WHERE id = $1`, [alert.user_id]);
  const caller = await one(`SELECT name FROM users WHERE id = $1`, [alert.caller_id]);
  await ping(alert, host, firstName(caller?.name) || "Someone", n).catch(() => false);
  await require("../infra/jobs").enqueue(JOB, { id: Number(alert.id), n: n + 1 },
    { userId: Number(alert.user_id), delayMs: gapAfter(n) });
}

/**
 * The host has seen it: stops the pings and tells the caller. With no id,
 * every open alert of the host; with messageIds, the alerts for those
 * inbox messages. Returns how many were acknowledged.
 */
async function ack(userId, { id = null, messageIds = null } = {}) {
  await migrate();
  const params = [Number(userId), Date.now()];
  let where = "user_id = $1 AND acked_at IS NULL AND ended_at IS NULL";
  if (id) { params.push(Number(id)); where += ` AND id = $${params.length}`; }
  if (messageIds) { params.push(messageIds.map(Number)); where += ` AND message_id = ANY($${params.length}::bigint[])`; }
  const rows = await query(`UPDATE connect_urgent SET acked_at = $2 WHERE ${where} RETURNING *`, params);
  for (const r of rows) await tellCaller(r, true);
  return rows.length;
}

const PER_DAY = Number(process.env.CONNECT_URGENT_PER_DAY) || 3;

/**
 * An urgent message from one app user to another, from ordinary messaging
 * (the voice tool or the chat screen; owner, 2026-12-05). Saves it in the
 * recipient's inbox with the [URGENT] mark and starts the two rings.
 * At most PER_DAY urgent messages from one sender to one person a day; a
 * recipient who muted the sender gets the message without any ring.
 * Returns { ok, messageId } or { ok:false, limited:true } (nothing saved).
 */
async function sendUrgent({ fromId, to, text }) {
  const words = String(text || "").replace(/^\[URGENT\]\s*/i, "").trim().slice(0, 1000);
  const sent = await one(
    `SELECT COUNT(*)::int AS n FROM agent_messages
      WHERE from_user_id = $1 AND to_phone_number = $2 AND created_at > $3
        AND message LIKE '[URGENT]%'`,
    [fromId, to.phone_number, Date.now() - 86_400_000]);
  if ((sent?.n || 0) >= PER_DAY) return { ok: false, limited: true, perDay: PER_DAY };
  const row = await one(
    `INSERT INTO agent_messages (from_user_id, to_phone_number, message, created_at)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [fromId, to.phone_number, `[URGENT] ${words}`, Date.now()]);
  const muted = await require("../routes/chat").mutedBy(to.id, fromId).catch(() => false);
  if (!muted) {
    await start({ hostId: to.id, callerId: fromId, messageId: row.id, text: `[URGENT] ${words}` });
  }
  return { ok: true, messageId: Number(row.id), rang: !muted };
}

function register(jobs) {
  jobs.register(JOB, onJob);
}

// The host's alerts (the words are also in their inbox, agent_messages).
// The caller's own words live here too: their erase removes them.
const USER_TABLES = [["connect_urgent", "user_id"], ["connect_urgent", "caller_id"]];

module.exports = { migrate, start, ack, onJob, register, gapAfter, sendUrgent, USER_TABLES, JOB, MAX_PINGS, PER_DAY };
