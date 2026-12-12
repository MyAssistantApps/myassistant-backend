/**
 * ─────────────────────────────────────────────────────────────────────────
 *  NOTICES THAT KEEP PEOPLE (2026-12-12, docs/README.md engineering 6 and 7)
 *
 *  PLAN ENDING   a paid plan or trial ends within PLAN_END_NOTICE_DAYS
 *                (default 3): one push per plan period, so a renewal is a
 *                choice, not a surprise when the credits are gone.
 *  RUNNING LOW   credits (monthly + bought) under growth.lowAt while the
 *                wallet is ENFORCED, for someone who has paid before: one
 *                push per week at most. Free users are never told to buy.
 *  WIN-BACK      someone quiet for 3 days, then 7: one helpful line each
 *                time they go quiet, never more. A return resets it.
 *
 *  Rules shared with every other proactive push (proactive/scheduler.js):
 *  daytime only (10:00-20:00 local) and never in quiet hours; a kv key is
 *  CLAIMED before sending, so two sweeps or two servers cannot both send;
 *  nothing guilts or counts days back at the person. Switches:
 *  WALLET_NOTICES=off and WINBACK=off (both on by default).
 *
 *  The choice of message is pure (pickWallet, pickWinback) and tested
 *  without a clock or a database; sweep() gathers the facts and sends.
 * ─────────────────────────────────────────────────────────────────────────
 */
const DAY = 86_400_000;
const WINBACK_STEPS = [3, 7]; // days quiet

const off = (v) => /^(off|0|false|no)$/i.test(String(v || "").trim());

/** Local hour from an offset in minutes east of UTC. */
function hourAt(now, tz) {
  return new Date(now + tz * 60_000).getUTCHours();
}

/** Daytime for a notice: 10:00-20:00 local and outside quiet hours. */
function daytime(now, tz, env = process.env) {
  const h = hourAt(now, tz);
  if (h < 10 || h >= 20) return false;
  const qs = Number(env.QUIET_HOURS_START || 22), qe = Number(env.QUIET_HOURS_END || 7);
  const quiet = qs > qe ? h >= qs || h < qe : h >= qs && h < qe;
  return !quiet;
}

/** ISO year-week, for "at most once a week". */
function isoWeek(now) {
  const d = new Date(now);
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day + 3);
  const firstThu = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const wk = 1 + Math.round(((d - firstThu) / DAY - 3 + ((firstThu.getUTCDay() + 6) % 7)) / 7);
  return `${d.getUTCFullYear()}-W${String(wk).padStart(2, "0")}`;
}

const PLAN_NAMES = { plus: "Plus", pro: "Pro", professional: "Professional" };

/**
 * The wallet notice for one person now, or null. w = wallets row;
 * paidBefore = they have bought something; enforced = credits enforced.
 */
function pickWallet({ w, now, enforced, paidBefore, lowAt, endDays = 3 }) {
  if (!w) return null;
  const plan = String(w.plan || "free");
  const end = Number(w.period_end) || 0;
  if (plan !== "free" && end > now && end - now <= endDays * DAY) {
    const days = Math.max(1, Math.ceil((end - now) / DAY));
    const name = PLAN_NAMES[plan] || "paid";
    return {
      key: `notice:plan-end:${w.user_id}:${end}`,
      title: `Your ${name} plan ends ${days === 1 ? "tomorrow" : `in ${days} days`}`,
      body: "Renew from Plans to keep your credits and features without a break.",
      data: { kind: "wallet", screen: "plans" },
    };
  }
  const left = (Number(w.monthly_left) || 0) + (Number(w.pack_left) || 0);
  if (enforced && paidBefore && left < lowAt) {
    return {
      key: `notice:low:${w.user_id}:${isoWeek(now)}`,
      title: "You're running low on credits",
      body: left > 0
        ? `${left} credits left. Top up from Plans so your assistant keeps working.`
        : "Your credits are used up. Top up from Plans so your assistant keeps working.",
      data: { kind: "wallet", screen: "plans" },
    };
  }
  return null;
}

const WINBACK_LINES = {
  3: ["Need a hand today?", "Ask me to set a reminder, plan your day or draft a message."],
  7: ["Your assistant is here when you need it", "Say what's on your mind: a reminder, a call to make, or tomorrow's plan."],
};

/**
 * The win-back notice for one person now, or null. lastSeen = their last
 * request (users.last_seen_at); createdAt = sign-up. One per step per
 * absence: the key carries lastSeen, so coming back starts afresh.
 */
function pickWinback({ userId, lastSeen, createdAt, now }) {
  const seen = Number(lastSeen) || 0;
  if (!seen || now - (Number(createdAt) || 0) < 3 * DAY) return null;
  const quietDays = (now - seen) / DAY;
  // The latest step reached, and only within a day of reaching it: someone
  // gone 40 days is not pinged out of the blue.
  const step = [...WINBACK_STEPS].reverse().find((d) => quietDays >= d && quietDays < d + 1);
  if (!step) return null;
  const [title, body] = WINBACK_LINES[step];
  return { key: `notice:winback:${userId}:${seen}:${step}`, title, body, data: { kind: "winback" } };
}

/** Claims a key; true only for the first claimer. */
async function claim(db, key) {
  const r = await db.query(
    "INSERT INTO kv (k, v) VALUES ($1,$2) ON CONFLICT (k) DO NOTHING RETURNING k", [key, String(Date.now())]);
  return r.length > 0;
}

/** One sweep; returns how many notices were sent. */
async function sweep({ now = Date.now(), send, env = process.env } = {}) {
  const db = require("../db");
  const push = send || ((t, title, body, data) => require("../services/push").sendNotification(t, title, body, data));
  const { tzOffsetOf } = require("../proactive/scheduler");
  let sent = 0;

  if (!off(env.WALLET_NOTICES)) {
    const billing = require("./service");
    const growth = require("./growth");
    const mode = await billing.mode().catch(() => "off");
    if (mode !== "off") {
      await require("./store").migrate();
      const lowAt = (await growth.config()).lowAt;
      const endDays = Math.max(1, Number(env.PLAN_END_NOTICE_DAYS) || 3);
      // Only rows that can produce a notice: a plan ending soon, or (when
      // enforced) a payer under the line.
      const rows = await db.query(
        `SELECT w.*, u.fcm_token, u.timezone, u.tz_offset_min,
                EXISTS (SELECT 1 FROM wallet_orders o WHERE o.user_id = w.user_id AND o.status = 'paid') AS paid_before
           FROM wallets w JOIN users u ON u.id = w.user_id
          WHERE u.fcm_token IS NOT NULL AND u.fcm_token <> ''
            AND ((w.plan <> 'free' AND w.period_end > $1 AND w.period_end <= $2)
              OR ($3 AND w.monthly_left + w.pack_left < $4))
          ORDER BY w.user_id LIMIT 5000`,
        [now, now + endDays * DAY, mode === "enforce", lowAt]).catch((e) => {
        console.warn("wallet notices: scan failed —", e.message); return [];
      });
      for (const r of rows) {
        if (!daytime(now, tzOffsetOf(r), env)) continue;
        const n = pickWallet({ w: r, now, enforced: mode === "enforce", paidBefore: Boolean(r.paid_before), lowAt, endDays });
        if (!n || !(await claim(db, n.key).catch(() => false))) continue;
        try { if (await push(r.fcm_token, n.title, n.body, n.data)) sent++; } catch (_) {}
      }
    }
  }

  if (!off(env.WINBACK)) {
    // Quiet for 3 to 4 or 7 to 8 days: everyone else is skipped by SQL.
    const rows = await db.query(
      `SELECT id, fcm_token, timezone, tz_offset_min, last_seen_at, created_at FROM users
        WHERE fcm_token IS NOT NULL AND fcm_token <> '' AND last_seen_at > 0
          AND ((last_seen_at <= $1 AND last_seen_at > $2) OR (last_seen_at <= $3 AND last_seen_at > $4))
        ORDER BY id LIMIT 5000`,
      [now - 3 * DAY, now - 4 * DAY, now - 7 * DAY, now - 8 * DAY]).catch((e) => {
      console.warn("win-back: scan failed —", e.message); return [];
    });
    for (const u of rows) {
      if (!daytime(now, tzOffsetOf(u), env)) continue;
      const n = pickWinback({ userId: u.id, lastSeen: u.last_seen_at, createdAt: u.created_at, now });
      if (!n || !(await claim(db, n.key).catch(() => false))) continue;
      try { if (await push(u.fcm_token, n.title, n.body, n.data)) sent++; } catch (_) {}
    }
  }
  return sent;
}

module.exports = { sweep, pickWallet, pickWinback, daytime, isoWeek };
