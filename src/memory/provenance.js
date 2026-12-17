/**
 * WHERE A MEMORY CAME FROM (SEC-H4, 2026-12-17).
 *
 * agent_memories.source already existed (memory/schema.js, default
 * 'conversation'). It now decides what a fact may do:
 *
 *   TRUSTED — the owner said it or agreed to it:
 *     'user'          the owner stated it (save tools, the Memory page)
 *     'confirmed'     an unconfirmed fact the owner then confirmed
 *     'conversation'  learned from the owner's own words (the column's
 *                     default, so EVERY row stored before this change
 *                     counts as user-sourced — backward compatible)
 *     'learned', 'consolidated'  derived from the above (memory/learning.js)
 *   UNTRUSTED — someone else's words, unconfirmed:
 *     'notification'  triage of a phone notification (notify/triage.js)
 *     'email', 'agent_message', 'web'  reserved for the same rule
 *
 * Rules (enforced in agents/memory.js and tools/registry.js):
 *   1. An untrusted fact never supersedes, revives or strengthens a
 *      trusted one; it is stored beside it with low confidence.
 *   2. In the prompt it sits in its own "unconfirmed" block that says it is
 *      not the owner's word and must not drive money or messages.
 *   3. A money or messaging tool call whose arguments carry an identifier
 *      (UPI ID, phone number, email, account-like number, link) that only
 *      an untrusted fact supplied marks the turn untrusted, so the existing
 *      prompt-injection gate asks the owner (live) or refuses (unattended).
 *
 * No new column, so no migration: unknown or empty sources are trusted,
 * exactly as they behaved before.
 */

const UNTRUSTED = new Set(["notification", "email", "agent_message", "web"]);
const TRUSTED_NAMED = new Set(["user", "confirmed", "conversation", "learned", "consolidated"]);

/** Confidence an unconfirmed (untrusted) fact is stored with. */
const UNCONFIRMED_CONFIDENCE = 0.3;

const cleanSource = (s) => String(s == null ? "" : s).trim().toLowerCase();

/** Did the owner state or confirm this? Old rows (any other source) did. */
function isTrustedSource(source) {
  return !UNTRUSTED.has(cleanSource(source));
}
const isTrustedRow = (row) => isTrustedSource(row && row.source);

/** The source stored for a new fact: a known value, else 'conversation'. */
function normaliseSource(source) {
  const s = cleanSource(source);
  if (!s) return "conversation";
  if (UNTRUSTED.has(s) || TRUSTED_NAMED.has(s)) return s;
  return s.replace(/[^a-z_]/g, "").slice(0, 30) || "conversation";
}

/* ------------------------------------------------------------------ */
/* Identifiers a fact can plant                                        */
/* ------------------------------------------------------------------ */

const VPA_RX = /\b[a-z0-9][a-z0-9._-]{1,63}@[a-z][a-z0-9.-]{1,63}\b/gi; // UPI IDs and emails
const URL_RX = /\b(?:https?:\/\/|www\.)[^\s"'<>]{3,200}/gi;
const DIGITS_RX = /(?:\+?\d[\d\s-]{7,22}\d)/g;

/** Normalised identifiers in a text: VPAs/emails, phone/account digit runs
 *  (last 10 digits, 8+ digits only), and link hosts. */
function identifiersIn(text) {
  const t = String(text || "");
  const out = new Set();
  for (const m of t.match(VPA_RX) || []) out.add("id:" + m.toLowerCase());
  for (const m of t.match(DIGITS_RX) || []) {
    const d = m.replace(/\D/g, "");
    if (d.length >= 8) out.add("num:" + d.slice(-10));
  }
  for (const m of t.match(URL_RX) || []) {
    const host = m.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split(/[/?#:]/)[0];
    if (host) out.add("url:" + host);
  }
  return out;
}

/** Every string inside tool arguments, flattened (bounded). */
function argText(args, depth = 0) {
  if (args == null || depth > 4) return "";
  if (typeof args === "string") return args;
  if (typeof args === "number") return String(args);
  if (Array.isArray(args)) return args.slice(0, 50).map((v) => argText(v, depth + 1)).join(" ");
  if (typeof args === "object") {
    return Object.keys(args).slice(0, 50).map((k) => argText(args[k], depth + 1)).join(" ");
  }
  return "";
}

/**
 * Pure: does this call use an identifier that ONLY an untrusted fact
 * supplied? An identifier the owner also stated (a trusted row) is theirs.
 * @returns {{ tainted: boolean, facts: string[] }}
 */
function argsUseUnconfirmed(args, rows) {
  const ids = identifiersIn(argText(args));
  if (!ids.size) return { tainted: false, facts: [] };
  const trustedIds = new Set();
  for (const r of rows || []) if (isTrustedRow(r)) for (const i of identifiersIn(r.fact)) trustedIds.add(i);
  const facts = [];
  for (const r of rows || []) {
    if (isTrustedRow(r)) continue;
    for (const i of identifiersIn(r.fact)) {
      if (ids.has(i) && !trustedIds.has(i)) { facts.push(r.fact); break; }
    }
  }
  return { tainted: facts.length > 0, facts };
}

/**
 * The same check against the owner's stored memories. Never throws; with
 * no database (or no untrusted rows) it answers "not tainted".
 */
async function callUsesUnconfirmedMemory(userId, args) {
  try {
    if (!userId) return { tainted: false, facts: [] };
    if (!identifiersIn(argText(args)).size) return { tainted: false, facts: [] };
    const { query } = require("../db");
    const rows = await query(
      `SELECT fact, source FROM agent_memories WHERE user_id=$1 AND valid=1 ORDER BY id DESC LIMIT 300`,
      [userId]
    );
    return argsUseUnconfirmed(args, rows);
  } catch (_) {
    return { tainted: false, facts: [] };
  }
}

module.exports = {
  UNTRUSTED,
  UNCONFIRMED_CONFIDENCE,
  isTrustedSource,
  isTrustedRow,
  normaliseSource,
  identifiersIn,
  argText,
  argsUseUnconfirmed,
  callUsesUnconfirmedMemory,
};
