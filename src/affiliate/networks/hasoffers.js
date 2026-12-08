/**
 * Networks on the HasOffers-style tracker (vCommission, Involve Asia): an
 * offer id per brand and our affiliate id; the click id rides as aff_sub.
 *   https://<tracker>?offer_id=<offer>&aff_id=<us>&aff_sub=<click>&url=<page>
 * Postback, our names on the left (the purchase's id and our commission
 * are read under these two names only, cashback/service.js FIXED):
 *   aff_sub={aff_sub}&transaction_id={transaction_id}&commission={payout}
 *   &sale_amount={sale_amount}&status={status}&store={offer_name}&currency={currency}
 */
const { jsonEnv, env } = require("./common");

function hasOffers({ id, name, prefix, tracker, fields }) {
  const offers = () => jsonEnv(`${prefix}_OFFERS`);
  return {
    id,
    name,
    keys: [`${prefix}_AFF_ID`, `${prefix}_OFFERS`],
    configured: () => Boolean(env(`${prefix}_AFF_ID`)) && Object.keys(offers()).length > 0,
    covers: (m) => Boolean(offers()[m.id]),
    wrap(m, dest, clickId) {
      const u = new URL(env(`${prefix}_TRACKER`) || tracker);
      u.searchParams.set("offer_id", String(offers()[m.id]));
      u.searchParams.set("aff_id", env(`${prefix}_AFF_ID`));
      if (clickId) u.searchParams.set("aff_sub", clickId);
      u.searchParams.set("url", dest);
      return u.toString();
    },
    fields: {
      click: ["aff_sub", "subid"],
      sale: ["sale_amount", "sale_amount_local"],
      merchant: ["offer_name", "store"],
      ...fields,
    },
    statusWords: {},
  };
}

module.exports = {
  vcommission: hasOffers({ id: "vcommission", name: "vCommission", prefix: "VCOMMISSION",
    tracker: "https://track.vcommission.com/click" }),
  involveasia: hasOffers({ id: "involveasia", name: "Involve Asia", prefix: "INVOLVEASIA",
    tracker: "https://invol.co/aff_m", fields: { status: ["conversion_status", "status"] } }),
};
