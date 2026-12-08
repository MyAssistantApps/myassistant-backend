/**
 * Shared pieces for the affiliate network adapters (networks/index.js).
 */

/** A JSON object from the environment ({"myntra":"123"}), or {}. */
// Parsed once per value: links are built for every partner on every load.
const parsed = new Map();
function jsonEnv(name) {
  const raw = process.env[name] || "";
  if (!raw) return {};
  const hit = parsed.get(name);
  if (hit && hit.raw === raw) return hit.value;
  let value = {};
  try {
    const j = JSON.parse(raw);
    value = j && typeof j === "object" && !Array.isArray(j) ? j : {};
  } catch (_) { /* a malformed setting is no setting */ }
  parsed.set(name, { raw, value });
  return value;
}

const env = (name) => String(process.env[name] || "").trim();

/**
 * A tracking link from a base the network gave us. A base with {url} and
 * {click} placeholders is filled in; otherwise the destination and our
 * click id are added as the network's own parameters.
 */
function fill(base, { dest, clickId, urlParam, clickParam }) {
  const b = String(base || "").trim();
  if (!/^https:\/\//i.test(b)) return null;
  if (b.includes("{url}") || b.includes("{click}")) {
    return b.replace(/\{url\}/g, encodeURIComponent(dest)).replace(/\{click\}/g, encodeURIComponent(clickId || ""));
  }
  try {
    const u = new URL(b);
    if (urlParam) u.searchParams.set(urlParam, dest);
    if (clickParam && clickId) u.searchParams.set(clickParam, clickId);
    return u.toString();
  } catch (_) {
    return null;
  }
}

module.exports = { jsonEnv, env, fill };
