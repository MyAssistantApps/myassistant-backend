/**
 * AFFILIATE NETWORKS — one adapter per network (owner, 2026-12-08: "there
 * are many platforms that provide affiliate links ... integrate all of
 * them that are easy for us to connect").
 *
 * Each adapter: { id, name, keys, configured(), covers(merchant),
 * wrap(merchant, page, clickId) → tracking url, fields (its postback
 * names), statusWords, pull?({since}) → rows for the reconcile, under the
 * postback's own names }. The purchase's id and our commission are NOT in
 * `fields`: every network reports them as transaction_id and commission
 * (cashback/service.js FIXED), so one purchase is always one row.
 * Configured purely by the server's env; with nothing set, every link
 * opens untracked exactly as before.
 *
 * ROUTING: a partner can be on several networks. AFFILIATE_ROUTES
 * ({"myntra":["admitad","cuelinks"]}) sets the order for a partner;
 * otherwise ORDER below. The first configured network that covers the
 * partner wraps its link.
 */
const { jsonEnv } = require("./common");
const cuelinks = require("./cuelinks");
const admitad = require("./admitad");
const { vcommission, involveasia } = require("./hasoffers");
const { inrdeals, impact, awin } = require("./linked");

const ADAPTERS = [admitad, cuelinks, vcommission, involveasia, inrdeals, impact, awin];
const BY_ID = new Map(ADAPTERS.map((a) => [a.id, a]));
/** Brand-specific programmes first (better rates), then Cuelinks for the rest. */
const ORDER = ["admitad", "vcommission", "involveasia", "impact", "awin", "inrdeals", "cuelinks"];

function routeFor(m) {
  const own = jsonEnv("AFFILIATE_ROUTES")[m.id];
  const order = Array.isArray(own) ? [...own.map(String), ...ORDER] : ORDER;
  for (const id of order) {
    const a = BY_ID.get(id);
    if (a && a.configured() && a.covers(m)) return a;
  }
  return null;
}

function configured() {
  return ADAPTERS.filter((a) => a.configured());
}

module.exports = { ADAPTERS, BY_ID, ORDER, routeFor, configured };
