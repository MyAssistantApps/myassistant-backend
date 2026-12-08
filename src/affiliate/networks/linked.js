/**
 * Networks where each brand has its own tracking link from the dashboard
 * (INRDeals, Impact, Awin). A link may carry {url} and {click}
 * placeholders; otherwise the network's own parameters are added.
 */
const { jsonEnv, env, fill } = require("./common");

/** INRDeals: INRDEALS_LINKS {"myntra":"https://…{url}…{click}"}. Postback: ask support. */
const inrdeals = {
  id: "inrdeals",
  name: "INRDeals",
  keys: ["INRDEALS_LINKS"],
  configured: () => Object.keys(jsonEnv("INRDEALS_LINKS")).length > 0,
  covers: (m) => Boolean(jsonEnv("INRDEALS_LINKS")[m.id]),
  wrap: (m, dest, clickId) => fill(jsonEnv("INRDEALS_LINKS")[m.id], { dest, clickId, urlParam: "url", clickParam: "subid" }),
  fields: { click: ["subid", "sub_id"], txn: ["transaction_id", "order_id"] },
  statusWords: {},
};

/**
 * Impact: IMPACT_LINKS {"brand":"https://brand.sjv.io/c/…"} → ?subId1=<click>&u=<page>.
 * Postback (Event Notifications): subid={SubId1}&transaction_id={ActionId}
 *   &commission={Payout}&status={Status}&store={CampaignName}
 */
const impact = {
  id: "impact",
  name: "Impact",
  keys: ["IMPACT_LINKS"],
  configured: () => Object.keys(jsonEnv("IMPACT_LINKS")).length > 0,
  covers: (m) => Boolean(jsonEnv("IMPACT_LINKS")[m.id]),
  wrap: (m, dest, clickId) => fill(jsonEnv("IMPACT_LINKS")[m.id], { dest, clickId, urlParam: "u", clickParam: "subId1" }),
  fields: { click: ["subid", "SubId1", "subId1"], txn: ["transaction_id", "ActionId"], commission: ["commission", "Payout"],
    status: ["status", "Status", "State"], merchant: ["store", "CampaignName"] },
  statusWords: { pending: ["locked"], confirmed: [], rejected: ["reversed"] },
};

/**
 * Awin: AWIN_PUBLISHER_ID + AWIN_MERCHANTS {"booking":"6776"} →
 * https://www.awin1.com/cread.php?awinmid=…&awinaffid=…&clickref=<click>&ued=<page>
 * Postback (Transaction Notifications): subid=!!!clickRef!!!&transaction_id=!!!id!!!
 *   &commission=!!!commission!!!&sale_amount=!!!amount!!!&store=!!!merchantName!!!
 */
const awin = {
  id: "awin",
  name: "Awin",
  keys: ["AWIN_PUBLISHER_ID", "AWIN_MERCHANTS"],
  configured: () => Boolean(env("AWIN_PUBLISHER_ID")) && Object.keys(jsonEnv("AWIN_MERCHANTS")).length > 0,
  covers: (m) => Boolean(jsonEnv("AWIN_MERCHANTS")[m.id]),
  wrap(m, dest, clickId) {
    const u = new URL("https://www.awin1.com/cread.php");
    u.searchParams.set("awinmid", String(jsonEnv("AWIN_MERCHANTS")[m.id]));
    u.searchParams.set("awinaffid", env("AWIN_PUBLISHER_ID"));
    if (clickId) u.searchParams.set("clickref", clickId);
    u.searchParams.set("ued", dest);
    return u.toString();
  },
  fields: { click: ["subid", "clickRef", "clickref"], txn: ["transaction_id", "transactionId", "id"],
    commission: ["commission", "commissionAmount"], sale: ["sale_amount", "transactionAmount", "amount"],
    merchant: ["store", "merchantName"] },
  statusWords: {},
};

module.exports = { inrdeals, impact, awin };
