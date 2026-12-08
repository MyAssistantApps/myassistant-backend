/**
 * ADMITAD (admitad.com) — one deeplink base per brand programme, from the
 * dashboard ("https://ad.admitad.com/g/abc123/"); we add ?subid=<click>
 * &ulp=<page>.
 *
 * Env: ADMITAD_LINKS {"flipkart":"https://ad.admitad.com/g/…/", …};
 * ADMITAD_CLIENT_ID + ADMITAD_CLIENT_SECRET (optional) for the reconcile
 * (statistics/actions API, scope "statistics").
 * Postback (Tools → Postback), our names on the left:
 *   subid=[[[subid]]]&transaction_id=[[[action_id]]]&commission=[[[payment_sum]]]
 *   &sale_amount=[[[order_sum]]]&status=[[[status]]]&store=[[[offer_name]]]
 *   &currency=[[[currency]]]
 * The statistics API's rows are handed back under the same names
 * (normalize), so a purchase is one row whichever way it arrives.
 * Statuses: pending, approved, declined. "approved" is Admitad's last word
 * on a purchase (it never says "paid"), so it CONFIRMS the cashback;
 * approved_but_stalled stays pending. Amounts must be in INR: any other
 * currency is refused and the admin inbox is told (cashback/service.js).
 */
const { jsonEnv, env, fill } = require("./common");

const links = () => jsonEnv("ADMITAD_LINKS");

module.exports = {
  id: "admitad",
  name: "Admitad",
  keys: ["ADMITAD_LINKS", "ADMITAD_CLIENT_ID", "ADMITAD_CLIENT_SECRET"],
  configured: () => Object.keys(links()).length > 0,
  covers: (m) => Boolean(links()[m.id]),
  wrap: (m, dest, clickId) => fill(links()[m.id], { dest, clickId, urlParam: "ulp", clickParam: "subid" }),
  fields: {
    click: ["subid", "subid1"],
    sale: ["sale_amount", "order_sum"],
    merchant: ["store", "offer_name"],
    when: ["date", "action_date", "time"],
  },
  statusWords: { confirmed: ["approved"], pending: ["approved_but_stalled", "approved but stalled"] },
  /** A statistics/actions row under the postback's names. */
  normalize: (row) => ({
    transaction_id: row.action_id,
    commission: row.payment,
    sale_amount: row.cart,
    status: row.status,
    subid: row.subid,
    store: row.advcampaign_name,
    date: row.action_date,
    currency: row.currency,
  }),
  async pull({ since, fetchFn = fetch }) {
    const id = env("ADMITAD_CLIENT_ID");
    const secret = env("ADMITAD_CLIENT_SECRET");
    if (!id || !secret) return [];
    const t = await fetchFn("https://api.admitad.com/token/", {
      method: "POST",
      headers: { Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: id, scope: "statistics" }),
    });
    if (!t.ok) throw new Error(`admitad token ${t.status}`);
    const token = (await t.json()).access_token;
    const d = new Date(since);
    const day = `${String(d.getUTCDate()).padStart(2, "0")}.${String(d.getUTCMonth() + 1).padStart(2, "0")}.${d.getUTCFullYear()}`;
    const rows = [];
    for (let offset = 0; offset < 5000; offset += 500) {
      const u = new URL("https://api.admitad.com/statistics/actions/");
      u.searchParams.set("status_updated_start", day);
      u.searchParams.set("limit", "500");
      u.searchParams.set("offset", String(offset));
      const r = await fetchFn(u, { headers: { Authorization: `Bearer ${token}` } });
      if (!r.ok) throw new Error(`admitad actions ${r.status}`);
      const list = (await r.json()).results || [];
      rows.push(...list.map(module.exports.normalize));
      if (list.length < 500) break;
    }
    return rows;
  },
};
