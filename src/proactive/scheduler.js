/**
 * PROACTIVE — the things Hari does without being asked.
 *
 * Everything else in this codebase is reactive: the user speaks, Hari
 * answers. This is the half that makes an assistant feel like staff rather
 * than a search box — the nudge before a promise slips, the briefing before
 * a meeting starts.
 *
 * THREE SWEEPS, one timer:
 *
 *   commitments  Something the user promised is coming due. Nudge once,
 *                well before the deadline, naming the person it is owed to.
 *
 *   meetings     A calendar event starts soon. Push a brief: who they are
 *                meeting, their case file, what was last discussed, and
 *                anything still owed to them.
 *
 *   fares        A watched flight route is re-priced; alert on a real drop
 *                or when the user's target is met.
 *
 * THE RULE THAT MAKES PROACTIVE TOLERABLE: never interrupt twice for the
 * same thing. A commitment carries `nudged_at`; a meeting brief records the
 * event id in `kv`. An assistant that repeats itself gets its
 * notifications turned off, and then the useful one never arrives either.
 *
 * QUIET HOURS are respected for anything non-urgent — a 3am nudge about
 * Friday's proposal is a reason to uninstall.
 */
const { query, one, run } = require("../db");
const push = require("../services/push");
const { offsetOr } = require("../services/tz");
const commitments = require("../commitments/service");

const SWEEP_MS = Number(process.env.PROACTIVE_SWEEP_MS || 10 * 60 * 1000);
const QUIET_START = Number(process.env.QUIET_HOURS_START || 22); // 22:00
const QUIET_END = Number(process.env.QUIET_HOURS_END || 7); //  07:00
const MEETING_LEAD_MS = Number(process.env.MEETING_BRIEF_LEAD_MS || 25 * 60 * 1000);

let timer = null;

/** Local hour for a user, from their stored tz offset (defaults to IST). */
function localHour(tzOffsetMin = 330) {
  return new Date(Date.now() + tzOffsetMin * 60_000).getUTCHours();
}

/**
 * WHEN A REMINDER CALL MAY RING SOMEONE (2026-11-28). The appointment,
 * hearing and recall sweeps place calls to people who are not our users;
 * until now nothing stopped one going out at 3 a.m. Calls go out between
 * 9:00 and 20:00 India time (REMINDER_CALL_HOURS="9-20" to change). Outside
 * that the sweep does nothing and CLAIMS nothing, so the call is placed
 * when the window opens, if it is still early enough to be a reminder.
 */
function reminderCallHours(now = Date.now()) {
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(String(process.env.REMINDER_CALL_HOURS || "9-20").trim());
  const from = m ? Number(m[1]) : 9, to = m ? Number(m[2]) : 20;
  const hour = new Date(now + 5.5 * 3600_000).getUTCHours();
  return hour >= from && hour < to;
}

function inQuietHours(tzOffsetMin) {
  const h = localHour(tzOffsetMin);
  return QUIET_START > QUIET_END
    ? h >= QUIET_START || h < QUIET_END
    : h >= QUIET_START && h < QUIET_END;
}

/* ------------------------------------------------------------------ *
 * SWEEP 1 — COMMITMENT NUDGES
 * ------------------------------------------------------------------ */

async function sweepCommitments() {
  let due = [];
  try {
    due = await commitments.dueSoon({ withinMs: 4 * 60 * 60 * 1000 });
  } catch (_) {
    return 0;
  }

  let sent = 0;
  for (const c of due) {
    if (!c.fcm_token) {
      // No device registered. Still mark it, or the row is re-examined on
      // every sweep forever.
      await commitments.markNudged(c.id).catch(() => {});
      continue;
    }
    if (inQuietHours(tzOffsetOf(c))) continue; // their night, not IST: try again later

    const overdue = Number(c.due_at) < Date.now();
    const who = c.owed_to ? ` to ${c.owed_to}` : "";
    try {
      await push.sendNotification(
        c.fcm_token,
        overdue ? "Overdue" : "Due Soon",
        `You agreed to ${lowerFirst(c.text)}${who}.`,
        { kind: "commitment" }
      );
      await commitments.markNudged(c.id);
      sent++;
    } catch (_) {
      // A failed push is still an attempt. Unmarked, a dead token's rows
      // were retried every sweep — and the oldest fifty of them filled
      // dueSoon's LIMIT, so newer commitments were never nudged at all.
      await commitments.markNudged(c.id).catch(() => {});
    }
  }
  return sent;
}

function lowerFirst(s) {
  const t = String(s || "").trim();
  return t ? t[0].toLowerCase() + t.slice(1) : t;
}

/* ------------------------------------------------------------------ *
 * SWEEP 2 — PRE-MEETING BRIEFS
 * ------------------------------------------------------------------ */

/**
 * Users with Google linked AND a device to notify. Anyone else cannot be
 * briefed, so they are never scanned — this keeps the sweep proportional
 * to the users who can actually benefit rather than to the whole table.
 */
async function briefableUsers() {
  return everyUser(
    `SELECT u.id, u.fcm_token
       FROM users u JOIN google_tokens g ON g.user_id = u.id
      WHERE u.fcm_token IS NOT NULL AND u.fcm_token <> ''`, "u.id"
  ).catch((e) => { console.warn("brief sweep: user scan failed —", e.message); return []; });
}

/**
 * EVERY matching user, a page at a time (keyset on id). The sweeps used a
 * bare LIMIT 200/500 with no ORDER BY, so past that many users with a
 * push token the rest silently never got a morning brief, a date reminder
 * or a meeting brief — and which ones were left out changed from tick to
 * tick. `sql` is a SELECT with a WHERE clause and no ORDER BY/LIMIT.
 */
async function everyUser(sql, idCol = "id", page = 500) {
  const out = [];
  let after = 0;
  for (;;) {
    const rows = await query(`${sql} AND ${idCol} > $1 ORDER BY ${idCol} LIMIT $2`, [after, page]);
    out.push(...rows);
    if (rows.length < page) return out;
    after = Number(rows[rows.length - 1].id);
  }
}

async function alreadyBriefed(userId, eventId) {
  const k = `brief:${userId}:${eventId}`;
  const row = await one(`SELECT v FROM kv WHERE k=$1`, [k]).catch(() => null);
  return Boolean(row);
}

async function markBriefed(userId, eventId) {
  const k = `brief:${userId}:${eventId}`;
  await run(
    `INSERT INTO kv (k, v) VALUES ($1,$2) ON CONFLICT (k) DO NOTHING`,
    [k, String(Date.now())]
  ).catch(() => {});
}

/**
 * Builds the brief for one meeting: the case file, the last thing
 * discussed, and anything still owed to them.
 *
 * Everything here comes from data the user already gave us. Nothing is
 * inferred about the other party.
 */
async function buildBrief(userId, event) {
  const parts = [];
  const names = (event.attendees || []).filter(Boolean);

  // The person's own file, if they are a client/patient the user keeps.
  for (const name of names.slice(0, 2)) {
    const bare = String(name).split("@")[0].replace(/[._]/g, " ").trim();
    const client = await one(
      `SELECT id, name, summary FROM clients
        WHERE user_id=$1 AND lower(name) LIKE $2 LIMIT 1`,
      [userId, `%${bare.toLowerCase()}%`]
    ).catch(() => null);
    if (!client) continue;

    if (client.summary) parts.push(`${client.name}: ${client.summary}`);
    // Column is `text` — querying a nonexistent `note` column made this
    // silently return null on every sweep, so "Last note" never appeared.
    const note = await one(
      `SELECT text FROM client_notes WHERE client_id=$1 ORDER BY id DESC LIMIT 1`,
      [client.id]
    ).catch(() => null);
    if (note?.text) parts.push(`Last note: ${String(note.text).slice(0, 160)}`);
  }

  // Anything the user promised these people and hasn't done — the single
  // most useful thing to know walking into a room.
  if (names.length) {
    const owed = await query(
      `SELECT text, owed_to FROM commitments
        WHERE user_id=$1 AND status='open'
          AND owed_to <> '' AND (${names.map((_, i) => `lower($${i + 2}) LIKE '%' || lower(owed_to) || '%'`).join(" OR ")})
        LIMIT 3`,
      [userId, ...names.map((n) => String(n))]
    ).catch(() => []);
    for (const o of owed) parts.push(`Pending for ${o.owed_to}: ${o.text}`);
  }

  return parts;
}

async function sweepMeetings() {
  const users = await briefableUsers();
  if (!users.length) return 0;

  const gapi = require("../google/api");
  let sent = 0;

  for (const u of users) {
    let prep;
    try {
      prep = await gapi.meetingPrep(u.id);
    } catch (_) {
      continue;
    }
    if (!prep?.event?.start) continue;

    const startsIn = new Date(prep.event.start).getTime() - Date.now();
    // Only the window just before it starts. Too early and it is forgotten;
    // after it starts it is useless.
    if (startsIn <= 0 || startsIn > MEETING_LEAD_MS) continue;
    if (await alreadyBriefed(u.id, prep.event.id)) continue;

    const extra = await buildBrief(u.id, prep.event);
    const mins = Math.max(1, Math.round(startsIn / 60000));
    const withWho = prep.event.attendees?.length
      ? ` with ${prep.event.attendees.slice(0, 2).join(", ")}`
      : "";

    const body =
      extra.length
        ? extra.join(" · ").slice(0, 480)
        : prep.emails?.length
          ? `Recent: ${prep.emails[0].subject}`
          : "No notes on file.";

    try {
      await push.sendNotification(
        u.fcm_token,
        `${prep.event.title} in ${mins} min${withWho}`,
        body,
        { kind: "meeting_brief" }
      );
      await markBriefed(u.id, prep.event.id);
      sent++;
    } catch (_) {}
  }
  return sent;
}

/* ------------------------------------------------------------------ *
 * SWEEP 4 — THE MORNING BRIEF
 * ------------------------------------------------------------------ */
// One push at the start of the user's day: agenda, unread messages,
// promises still open, weather. The same aggregation the home dashboard
// and the spoken daily_brief use (services/brief.js) — three views, one
// truth. Delivered once per LOCAL day (kv key morning:{uid}:{date}), only
// inside the delivery window, and only when there is actually something
// to say — a daily push about an empty day trains the user to swipe
// every notification away, including the ones that matter.
// Tune with MORNING_BRIEF_HOUR (default 8, local) and
// MORNING_BRIEF_WINDOW_H (default 3); disable with MORNING_BRIEF=off.

const MORNING_HOUR = Number(process.env.MORNING_BRIEF_HOUR || 8);
const MORNING_WINDOW_H = Number(process.env.MORNING_BRIEF_WINDOW_H || 3);

/**
 * Minutes east of UTC for a user row: what the phone last reported
 * (tz_offset_min), else a numeric timezone field, else IST.
 */
function tzOffsetOf(u) {
  const reported = offsetOr(u?.tz_offset_min, null);
  if (reported !== null) return reported;
  const n = Number(u?.timezone);
  return Number.isFinite(n) && Math.abs(n) <= 840 && u?.timezone !== "" ? n : 330;
}

function localDateKey(tzOffsetMin) {
  return new Date(Date.now() + tzOffsetMin * 60_000).toISOString().slice(0, 10);
}

function hhmmLocal(ms, tzOffsetMin) {
  const d = new Date(ms + tzOffsetMin * 60_000);
  const h24 = d.getUTCHours();
  const h = h24 % 12 === 0 ? 12 : h24 % 12;
  const m = String(d.getUTCMinutes()).padStart(2, "0");
  return `${h}:${m} ${h24 < 12 ? "am" : "pm"}`;
}

/** Compact push body from a Today brief. Exported for tests. */
function morningBody(b, tzOffsetMin) {
  const bits = [];
  if (b.agenda.length) {
    const first = b.agenda[0];
    const at = first.at ? ` at ${hhmmLocal(first.at, tzOffsetMin)}` : "";
    bits.push(
      `${b.agenda.length} on your agenda; first: ${first.title}${at}`
    );
  }
  if (b.messages.length) {
    bits.push(
      `${b.messages.length} message${b.messages.length === 1 ? "" : "s"} pending (${b.messages[0].from})`
    );
  }
  if (b.promises.length) bits.push(`Pending commitment: ${b.promises[0].text}`);
  if (b.weather_line) bits.push(b.weather_line);
  return bits.join(" · ").slice(0, 320);
}

/** One short line for a morning with nothing on it. Rotates by date so
 *  the same sentence does not arrive every quiet day of the week. */
function quietMorningLine() {
  const lines = [
    "Nothing is scheduled today. Ask your assistant to arrange your day.",
    "Your day is clear. Your assistant can help you plan it.",
    "No meetings or commitments are due. Your assistant is available.",
    "A clear day. Your assistant can set reminders on request.",
    "Nothing is pending. Your assistant can review your mail or your week.",
  ];
  return lines[new Date().getDate() % lines.length];
}

async function sweepMorningBriefs() {
  if (process.env.MORNING_BRIEF === "off") return 0;

  const users = await everyUser(
    `SELECT id, name, fcm_token, timezone, tz_offset_min, brief_hour, brief_push FROM users
      WHERE fcm_token IS NOT NULL AND fcm_token <> ''`
  ).catch((e) => { console.warn("morning brief sweep: user scan failed —", e.message); return []; });
  if (!users.length) return 0;

  const { buildBrief } = require("../services/brief");
  let sent = 0;

  for (const u of users) {
    if (Number(u.brief_push) === 0) continue; // turned off by voice
    const tz = tzOffsetOf(u);
    const h = localHour(tz);
    // The user's chosen hour (set_morning_brief) beats the deployment
    // default; the delivery window still applies after it.
    const wantHour =
      u.brief_hour !== null && Number.isFinite(Number(u.brief_hour))
        ? Number(u.brief_hour)
        : MORNING_HOUR;
    if (h < wantHour || h >= wantHour + MORNING_WINDOW_H) continue;
    if (inQuietHours(tz)) continue;

    const k = `morning:${u.id}:${localDateKey(tz)}`;
    const seen = await one(`SELECT v FROM kv WHERE k=$1`, [k]).catch(() => null);
    if (seen) continue;

    let b;
    try {
      b = await buildBrief(u.id, { tzOffsetMin: tz });
    } catch (_) {
      continue;
    }

    // Mark the day either way: an empty morning stays quiet, and a
    // reminder added at 09:30 belongs to the day already underway, not to
    // a late duplicate push.
    await run(
      `INSERT INTO kv (k, v) VALUES ($1,$2) ON CONFLICT (k) DO NOTHING`,
      [k, String(Date.now())]
    ).catch(() => {});

    // A QUIET DAY IS STILL A DAY. This used to `continue` here, which
    // meant anyone with an empty calendar — most people, most mornings —
    // never heard from their assistant at all, and the one habit that
    // brings them back never formed. They still get ONE short line, and
    // it offers the next useful thing instead of pretending to be news.
    // Silence is still available: brief_push=0 ("stop the morning
    // notifications") turns it off entirely.
    const quietDay =
      !b.agenda.length && !b.messages.length && !b.promises.length;

    const first = u.name ? String(u.name).split(" ")[0] : null;
    try {
      const ok = await push.sendNotification(
        u.fcm_token,
        first ? `Good morning, ${first} ☀️` : "Good morning ☀️",
        quietDay
          ? quietMorningLine()
          : morningBody(b, tz) || "Your day is ready. Tap to view your brief.",
        { kind: "morning_brief" }
      );
      if (ok) sent++;
    } catch (_) {}
  }
  return sent;
}

/* ------------------------------------------------------------------ *
 * SWEEP 5 — IMPORTANT DATES (birthdays, anniversaries)
 * ------------------------------------------------------------------ */
// The day BEFORE a saved person date, one push: "Tomorrow is Chetan's
// birthday". Day-before is the useful nudge — time enough to buy, book,
// or schedule a call. Once per date per year (kv), daytime only.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

async function sweepPersonDates() {
  const users = await everyUser(
    `SELECT id, fcm_token, timezone, tz_offset_min FROM users
      WHERE fcm_token IS NOT NULL AND fcm_token <> ''`
  ).catch((e) => { console.warn("date reminder sweep: user scan failed —", e.message); return []; });
  let sent = 0;

  for (const u of users) {
    const tz = tzOffsetOf(u);
    const h = localHour(tz);
    if (h < 8 || h >= 21 || inQuietHours(tz)) continue;

    const tomorrow = new Date(Date.now() + tz * 60_000 + 86_400_000);
    const rows = await query(
      `SELECT pd.id, pd.label, pd.month, pd.day, pd.year, c.name
         FROM person_dates pd JOIN clients c ON c.id = pd.person_id
        WHERE pd.user_id=$1 AND pd.month=$2 AND pd.day=$3`,
      [u.id, tomorrow.getUTCMonth() + 1, tomorrow.getUTCDate()]
    ).catch(() => []);

    for (const d of rows) {
      const k = `pdate:${u.id}:${d.id}:${tomorrow.getUTCFullYear()}`;
      const seen = await one(`SELECT v FROM kv WHERE k=$1`, [k]).catch(() => null);
      if (seen) continue;
      await run(
        `INSERT INTO kv (k, v) VALUES ($1,$2) ON CONFLICT (k) DO NOTHING`,
        [k, String(Date.now())]
      ).catch(() => {});
      const when = `${d.day} ${MONTHS[d.month - 1]}`;
      // Turning years into ages invites off-by-one embarrassment when the
      // stored year was a guess — state the date, not the number.
      try {
        const ok = await push.sendNotification(
          u.fcm_token,
          `🎂 Tomorrow: ${d.name}'s ${d.label}`,
          `${d.name}'s ${d.label} is tomorrow (${when}). Your assistant can ` +
            `schedule a call or a message.`,
          { kind: "person_date" }
        );
        if (ok) sent++;
      } catch (_) {}
    }
  }
  return sent;
}

/* ------------------------------------------------------------------ */

/** SWEEP 3 — fare watches. Re-prices routes the user is waiting on. */
async function sweepFares() {
  try {
    const out = await require("../travel/fares").sweep();
    return out.alerts || 0;
  } catch (_) {
    return 0;
  }
}

/**
 * PATIENT RECALL CALLS — the assistant phones the patient in the hours
 * before their recall/appointment is due ("this is a reminder from Dr
 * Dhanush's clinic…"). One attempt per recall, stamped BEFORE dialing so
 * a crashing call can never become a redial loop; the real result lands
 * in task_outcomes via the telephony webhooks.
 */
/**
 * A REMINDER CALL THAT WAS NOT PLACED IS NEVER SILENT (review, 2026-12-08).
 *
 * Each reminder is claimed before its call starts, so two sweeps never ring
 * a patient twice. The claim used to stand whatever happened next: a call
 * refused before anything was dialled (the account's phone not verified,
 * the day's allowance used) left the reminder marked done, the patient
 * unphoned and the professional none the wiser.
 *
 *  - Refused BEFORE dialling: the claim is given back ([release]), so the
 *    next sweep tries again for as long as the reminder is due.
 *  - Whatever the reason, the professional is told, once for that reminder:
 *    a notification, and a failed row under Calls.
 */
const remindersTold = new Set();
const NOT_DIALLED = (e) => Boolean(e) && (e.code === "quota" ||
  (e.code === "failed" && (e.reason === "plan" || e.reason === "caller_rejected")));

async function reminderNotPlaced({ userId, kind, id, who, what, error, release }) {
  if (NOT_DIALLED(error) && release) {
    await release().catch((e) => console.error(`${kind} reminder ${id}: the claim could not be given back:`, e.message));
  }
  const key = `${kind}:${id}`;
  if (remindersTold.has(key)) return;
  if (remindersTold.size > 5000) remindersTold.clear();
  remindersTold.add(key);
  const why = error && error.reason === "caller_rejected" ? "your own phone number is not verified yet"
    : error && error.code === "quota" ? "today's allowance of reminder calls has been used"
    : error && error.code === "bad_number" ? "their phone number is not one we can call"
    : "the call could not be started";
  const person = String(who || "").trim() || "your client";
  try {
    const outcomes = require("../outcomes/store");
    // A "failed" start has already left (and settled) its own Calls row.
    if (!(error && error.code === "failed")) {
      const row = await outcomes.create(userId, {
        kind: "agent_call", target: person, detail: `${what} reminder`, status: "failed", path: "relay" });
      if (row) await outcomes.update(userId, row.id, { status: "failed", reason: why });
    }
  } catch (_) { /* the notification below still goes */ }
  try {
    const u = await require("../db").one("SELECT fcm_token FROM users WHERE id = $1", [Number(userId)]);
    if (u && u.fcm_token) {
      await push.sendNotification(u.fcm_token, "Reminder Call Not Placed",
        `The reminder call to ${person} about their ${what} was not placed: ${why}. Please call them yourself.`,
        { kind: "reminder_call_failed" });
    }
  } catch (e) {
    console.error(`${kind} reminder ${id}: the professional could not be told:`, e.message);
  }
}

async function sweepPatientRecalls() {
  const agentCall = require("../agents/agentCall");
  if (!agentCall.enabled()) return;
  if (!reminderCallHours()) return;
  const practice = require("../practice/store");
  const outcomes = require("../outcomes/store");
  const db = require("../db");
  let due = [];
  try {
    due = await practice.recallsNeedingCall();
  } catch (e) {
    console.error("recall sweep query failed:", e.message);
    return;
  }
  let placed = 0;
  for (const r of due) {
    // One attempt, ever — and only by whoever claims it first.
    if (!(await practice.markCalled(r.id))) continue;
    placed++;
    try {
      const u = await db.one("SELECT name FROM users WHERE id = $1", [r.user_id]);
      const firstName = String(u?.name || "").split(" ")[0] || null;
      const whenTxt = new Date(Number(r.due_at)).toLocaleString("en-IN", {
        weekday: "long", day: "numeric", month: "long",
        hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata",
      });
      const task =
        `Remind them about their upcoming ${r.note ? `appointment for ${r.note}` : "appointment"} ` +
        `with ${firstName || "the doctor"} on ${whenTxt}. Ask nothing; just remind them warmly.`;
      await agentCall.start({
        userId: r.user_id,
        userName: firstName,
        toNumber: r.client_phone,
        contactName: r.client_name,
        task,
        lang: null,
        system: true,
      });
      // The Calls row is agentCall.start()'s; a second one here was never
      // settled and stayed "in progress" beside it.
      // Ids, never names: a patient's or client's name does not belong in a log (2026-11-25).
      console.log(`recall: calling for user ${r.user_id} (recall ${r.id})`);
    } catch (e) {
      console.error(`recall call (recall ${r.id}) failed to start:`, e?.message || e?.code);
      await reminderNotPlaced({ userId: r.user_id, kind: "recall", id: r.id, who: r.client_name,
        what: r.note ? `appointment for ${r.note}` : "appointment", error: e, release: () => practice.unmarkCalled(r.id) });
    }
  }
  return placed;
}

/**
 * SWEEP 6 — MOMENTUM. The evening check-in, the streak guard and the
 * Sunday recap: at most one a day, for people who use it (2026-09-25,
 * momentum/nudges.js holds the rules).
 */
async function sweepMomentum() {
  try {
    return await require("../momentum/nudges").sweep();
  } catch (_) {
    return 0;
  }
}

/**
 * APPOINTMENT REMINDER CALLS — same contract as recall calls above: one
 * attempt per appointment, stamped BEFORE dialling, 2–16 hours ahead
 * (clinic/store.appointmentsNeedingReminder). The single biggest lever on
 * no-shows, which cost a busy OPD a dozen empty slots a day.
 */
async function sweepAppointmentReminders() {
  const agentCall = require("../agents/agentCall");
  if (!agentCall.enabled()) return;
  if (!reminderCallHours()) return;
  const clinic = require("../clinic/store");
  let due = [];
  try {
    due = await clinic.appointmentsNeedingReminder();
  } catch (e) {
    console.error("appointment reminder query failed:", e.message);
    return;
  }
  for (const a of due) {
    // One attempt, ever: the conditional stamp is the claim, so a second
    // sweep (another replica, an overlapping tick) never rings twice.
    if (!(await clinic.markReminded(a.id))) continue;
    try {
      const first = String(a.doctor_name || "").split(" ")[0] || null;
      const whenTxt = new Date(Number(a.starts_at)).toLocaleString("en-IN", {
        weekday: "long", day: "numeric", month: "long",
        hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata",
      });
      await agentCall.start({
        userId: a.user_id,
        userName: first,
        toNumber: a.patient_phone,
        contactName: a.patient_name,
        system: true,
        task:
          // The reason for the visit is NOT said (2026-11-28): whoever picks
          // up the phone would hear it, and on a booking made from the public
          // page it is text a stranger typed.
          `This is an automated reminder call on behalf of Dr. ${first || "the doctor"}'s clinic; say so first. ` +
          `Remind them of their appointment with Dr. ${first || "the doctor"} on ${whenTxt}. ` +
          `Ask whether they will be able to come. ` +
          `If they cannot, say the clinic will call to find a new time.`,
        lang: null,
      });
      console.log(`appointment: reminding for user ${a.user_id} (appt ${a.id})`);
    } catch (e) {
      console.error(`appointment reminder (appt ${a.id}) failed:`, e?.message || e?.code);
      await reminderNotPlaced({ userId: a.user_id, kind: "appointment", id: a.id, who: a.patient_name,
        what: "appointment", error: e, release: () => clinic.unmarkReminded(a.id) });
    }
  }
}

/**
 * HEARING REMINDER CALLS (advocates) — the client is phoned 2–20 hours
 * before their hearing: which court, when, what to bring. Same contract as
 * the doctor's reminders: one attempt, stamped before dialling.
 */
async function sweepHearingReminders() {
  const agentCall = require("../agents/agentCall");
  if (!agentCall.enabled()) return;
  if (!reminderCallHours()) return;
  const pro = require("../pro/store");
  let due = [];
  try {
    due = await pro.hearingsNeedingReminder();
  } catch (e) {
    console.error("hearing reminder query failed:", e.message);
    return;
  }
  for (const h of due) {
    if (!(await pro.markHearingReminded(h.id))) continue; // one attempt, ever (claimed)
    try {
      const first = String(h.advocate_name || "").split(" ")[0] || null;
      const whenTxt = new Date(Number(h.at)).toLocaleString("en-IN", {
        weekday: "long", day: "numeric", month: "long",
        hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata",
      });
      await agentCall.start({
        userId: h.user_id,
        userName: first,
        toNumber: h.client_phone,
        contactName: h.client_name,
        system: true,
        task:
          `This is an automated reminder call on behalf of their advocate${first ? `, ${first}` : ""}; say so first. ` +
          `Remind them that their case has a hearing${h.court ? ` at ${h.court}` : ""} on ${whenTxt}. ` +
          `Their advocate asks them to be on time and to bring any ` +
          `documents they were asked for. Do not discuss the case itself; if they have questions, say the advocate will call back.`,
        lang: null,
      });
      console.log(`hearing: reminding for user ${h.user_id} (hearing ${h.id})`);
    } catch (e) {
      console.error(`hearing reminder (hearing ${h.id}) failed:`, e?.message || e?.code);
      await reminderNotPlaced({ userId: h.user_id, kind: "hearing", id: h.id, who: h.client_name,
        what: "hearing", error: e, release: () => pro.unmarkHearingReminded(h.id) });
    }
  }
}

async function sweep() {
  // Everything below is the server's own work (reminders, briefs, recall
  // calls): never refused by the Free pool (ops/spend.js background).
  return require("../ops/spend").background(sweepAll);
}

async function sweepAll() {
  // Calls whose result never came back (agentCall.closeStale): closed as
  // failed and the user told. On its own line — a failure here must not
  // cost the other sweeps.
  await require("../agents/agentCall").closeStale()
    .catch((e) => console.error("stale call sweep failed:", e.message));
  // Money and quota problems go to the developer's inbox (ops/alerts).
  await require("../ops/alerts").sweep()
    .catch((e) => console.error("ops alert sweep failed:", e.message));
  const results = await Promise.allSettled([
    sweepCommitments(),
    sweepPatientRecalls(),
    sweepMeetings(),
    sweepFares(),
    sweepMorningBriefs(),
    sweepPersonDates(),
    sweepMomentum(),
    // Appended AFTER the named ones: the results below are read by
    // position, so a sweep inserted mid-list would shift every count.
    sweepAppointmentReminders(),
    sweepHearingReminders(),
    // Monday morning: what the assistant did for a practice last week.
    require("./weeklyReport").sweep(),
  ]);
  // One name per sweep, in order — it used to unpack six results into four
  // names, so "briefs" logged the recall count and "fares" the meetings.
  const [nudges, recalls, briefs, fares, mornings, dates, momentum] = results.map((r) =>
    r.status === "fulfilled" ? Number(r.value) || 0 : 0
  );
  if (nudges || recalls || briefs || fares || mornings || dates || momentum) {
    console.log(
      `proactive: ${nudges} nudge(s), ${recalls} recall call(s), ${briefs} brief(s), ` +
        `${fares} fare alert(s), ${mornings} morning brief(s), ${dates} date reminder(s), ` +
        `${momentum} momentum nudge(s)`
    );
  }
  return { nudges, recalls, briefs, fares, mornings, dates, momentum };
}

function start() {
  // Calls left open by a restart are closed now, not after the first
  // interval (2026-10-11: rows stuck at "dialing" all evening).
  setTimeout(() => {
    require("../agents/agentCall").closeStale().catch(() => {});
  }, 30_000).unref?.();
  if (timer) return;
  // A failing sweep must never take the process down — it is background
  // work, and the assistant keeps answering either way. Nor may two run
  // at once: a sweep that outlasts the interval (slow calendar calls for
  // many users) would otherwise overlap the next and act twice.
  let running = false;
  timer = setInterval(() => {
    if (running) return;
    running = true;
    // One replica sweeps per tick (infra/leader.js): two would nudge,
    // brief and ring every user twice.
    require("../infra/leader").exclusive("proactive.sweep", sweep)
      .catch((e) => console.error("proactive sweep failed:", e.message))
      .finally(() => { running = false; });
  }, SWEEP_MS);
  timer.unref?.();
  console.log(`  proactive: sweeping every ${Math.round(SWEEP_MS / 60000)} min`);
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = {
  start, stop, sweep,
  sweepCommitments, sweepPatientRecalls, sweepAppointmentReminders, sweepHearingReminders, sweepMeetings, sweepFares, sweepMorningBriefs,
  _remindersTold: remindersTold,
  sweepPersonDates, sweepMomentum, everyUser,
  buildBrief, morningBody,
  inQuietHours, localHour, reminderCallHours,
};
