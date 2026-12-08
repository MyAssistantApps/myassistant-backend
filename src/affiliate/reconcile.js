/**
 * RECONCILE — a postback can be lost (our server restarting, a network
 * hiccup). Every few hours each network that has a reports API is asked
 * for its purchases of the last AFFILIATE_RECONCILE_DAYS (default 10) and
 * each is recorded exactly as a postback would be. Recording is idempotent
 * (one row per network + transaction id), so a purchase seen twice is
 * stored once and the user is told only when something really changed.
 *
 * AFFILIATE_RECONCILE=off stops it. Nothing runs for a network without
 * its API keys.
 */
const networks = require("./networks");

const EVERY_MS = 6 * 60 * 60_000;
let timer = null;
let running = false;

function days() {
  const n = Number(process.env.AFFILIATE_RECONCILE_DAYS);
  return Number.isFinite(n) && n > 0 && n <= 90 ? n : 10;
}

/** One pass over every network with a reports API. → { [network]: {seen, recorded, failed, error?} } */
async function runOnce({ now = Date.now(), fetchFn = fetch } = {}) {
  if (running) return { skipped: true };
  running = true;
  const service = require("../cashback/service");
  const out = {};
  try {
    for (const a of networks.configured()) {
      if (typeof a.pull !== "function") continue;
      const res = { seen: 0, recorded: 0, failed: 0 };
      out[a.id] = res;
      try {
        const rows = await a.pull({ since: now - days() * 86_400_000, fetchFn });
        res.seen = rows.length;
        for (const row of rows) {
          try {
            const r = service.readReport(a.id, row);
            const done = await service.recordConversion(r);
            if (done.created || done.changed) res.recorded++;
          } catch (_) {
            res.failed++;
          }
        }
      } catch (e) {
        res.error = String(e.message || e).slice(0, 200);
        console.warn(`affiliate reconcile ${a.id}:`, res.error);
      }
    }
  } finally {
    running = false;
  }
  return out;
}

function start() {
  if (timer || String(process.env.AFFILIATE_RECONCILE || "").toLowerCase() === "off") return;
  if (!networks.configured().some((a) => typeof a.pull === "function")) return;
  // One runner across every server process (infra/leader).
  const tick = () => require("../infra/leader").exclusive("affiliate.reconcile", () => runOnce()).catch(() => {});
  timer = setInterval(tick, EVERY_MS);
  timer.unref?.();
  setTimeout(tick, 5 * 60_000).unref?.();
}

module.exports = { runOnce, start };
