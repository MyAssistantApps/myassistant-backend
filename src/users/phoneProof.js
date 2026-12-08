/**
 * IS THE NUMBER PROVEN? (review, 2026-12-08)
 *
 * users.phone_verified_at says a number is attached to the account. That
 * was enough while every way of attaching one proved it. The testing switch
 * (ALLOW_DEV_PHONE_VERIFY, POST /phone/dev-verify) attaches a number that
 * was only TYPED, and everything worth money was gated on the same column:
 * a made-up number per account earned the welcome credits, the invite
 * credits and a Professional trial, and could withdraw cashback and place
 * AI calls.
 *
 * users.phone_verified_method now records how the number got there:
 *   sim    the SIM itself answered (Firebase Phone Number Verification)
 *   code   a code sent by WhatsApp or SMS was entered
 *   voice  a code read out in a phone call was entered
 *   typed  the testing switch: no proof at all
 *   ''     verified before this column existed; treated as proven, so no
 *          existing account loses anything
 *
 * A typed number still lets other people's assistants reach the account
 * (that is what the switch is for). It never counts for gifts, the trial,
 * a cashback withdrawal, AI calls or the higher daily spend cap, whether
 * the switch is on today or is turned on again later.
 */
const METHODS = new Set(["sim", "code", "voice", "typed"]);

/** The row has a number that was proven to be theirs. */
function proven(u) {
  return Boolean(u && u.phone_verified_at && String(u.phone_verified_method || "") !== "typed");
}

/** SQL for the same test on a users row; [alias] like "u." or "". */
function provenSql(alias = "") {
  return `(${alias}phone_verified_at IS NOT NULL AND COALESCE(${alias}phone_verified_method, '') <> 'typed')`;
}

/** The method to store for a channel a code went out on. */
function methodForChannel(channel) {
  return String(channel || "") === "call" ? "voice" : "code";
}

async function provenById(userId) {
  const u = await require("../db").one(
    "SELECT phone_verified_at, phone_verified_method FROM users WHERE id = $1", [Number(userId)]);
  return proven(u);
}

module.exports = { METHODS, proven, provenSql, provenById, methodForChannel };
