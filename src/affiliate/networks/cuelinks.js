/**
 * CUELINKS (cuelinks.com) — one publisher id wraps any partner it runs a
 * campaign for: https://linksredirect.com/?cid=…&subid=<click>&url=<page>.
 * `subid` is Cuelinks' Sub ID 1; it comes back as {aff_sub} in the postback
 * and as sub_id in the API (developers.cuelinks.com, read 2026-12-08).
 *
 * Env: CUELINKS_CID (links), CUELINKS_API_KEY (the reconcile; scope
 * read:transactions), CUELINKS_SUBID_PARAM (default "subid"),
 * CUELINKS_API_URL (default the v3 transactions endpoint).
 *
 * POSTBACK: dashboard → Global Postback → Transaction Update, GET to
 *   /cashback/cuelinks/hook/<CASHBACK_HOOK_SECRET>
 * with these parameters (our names on the left, Cuelinks' macros on the right):
 *   transaction_id={transaction_id}   sub_id={aff_sub}
 *   commission={user_commission}      sale_amount={sale_amount}
 *   status={status}                   store_name={campaign_name}
 *   transaction_date={transaction_date}   currency={currency}
 * Statuses: pending, validated, payable, invoice_raised, paid, rejected.
 *
 * THE API SAYS THE SAME THINGS UNDER OTHER NAMES. GET /pub_api/v3/
 * transactions returns { data: [...], meta: { next_page, ... } } and each
 * row carries `id` (the transaction's unique id, what the postback calls
 * {transaction_id}) and `user_commission` (our commission). normalize()
 * hands every row back under the postback's names, so a purchase is filed
 * under ONE id at ONE amount whichever way it arrives (cashback/service.js
 * FIXED). There is no "transaction_id" or "commission" field in the API
 * itself: read raw, every pulled row would be refused for want of an id.
 */
const { env } = require("./common");

const DEFAULT_API = "https://developers.cuelinks.com/pub_api/v3/transactions";
const PER_PAGE = 200; // the API allows up to 500
const MAX_PAGES = 50;

module.exports = {
  id: "cuelinks",
  name: "Cuelinks",
  keys: ["CUELINKS_CID", "CUELINKS_API_KEY"],
  configured: () => Boolean(env("CUELINKS_CID")),
  // Every network partner except Amazon (Cuelinks' Amazon campaign forbids
  // app traffic: owner, 2026-12-03).
  covers: (m) => m.program === "network",
  wrap(m, dest, clickId) {
    const u = new URL("https://linksredirect.com/");
    u.searchParams.set("cid", env("CUELINKS_CID"));
    u.searchParams.set("source", "linkkit");
    u.searchParams.set("url", dest);
    if (clickId) u.searchParams.set(env("CUELINKS_SUBID_PARAM") || "subid", clickId);
    return u.toString();
  },
  fields: {
    click: ["sub_id", "subid"],
    sale: ["sale_amount"],
    merchant: ["store_name", "campaign_name", "store"],
    when: ["transaction_date", "created_at"],
  },
  statusWords: {},
  /** A v3 transactions row under the postback's names (see above). */
  normalize: (row) => ({
    transaction_id: row && row.id != null ? String(row.id) : "",
    commission: row && row.user_commission,
    sale_amount: row && row.sale_amount,
    status: row && row.status,
    store_name: row && row.campaign_name,
    sub_id: row && row.sub_id,
    transaction_date: row && row.transaction_date,
    currency: row && row.currency,
  }),
  /**
   * Transactions changed since [since] (ms), under the postback's names.
   * updated_since is the API's own incremental parameter (it then ignores
   * the date range); pages follow meta.next_page. A row older than [since]
   * is dropped here as well, so a server that ignored the parameter could
   * not make us re-read a week of purchases as new.
   */
  async pull({ since, fetchFn = fetch }) {
    const key = env("CUELINKS_API_KEY");
    if (!key) return [];
    const base = env("CUELINKS_API_URL") || DEFAULT_API;
    const rows = [];
    let page = 1;
    for (let n = 0; n < MAX_PAGES && page; n++) {
      const u = new URL(base);
      u.searchParams.set("updated_since", new Date(since).toISOString());
      u.searchParams.set("sort", "updated_at");
      u.searchParams.set("order", "asc");
      u.searchParams.set("page", String(page));
      u.searchParams.set("per_page", String(PER_PAGE));
      const r = await fetchFn(u, { headers: { Authorization: `Token ${key}`, Accept: "application/json" } });
      if (!r.ok) throw new Error(`cuelinks transactions ${r.status}`);
      const j = await r.json();
      const list = Array.isArray(j) ? j : (j && (j.data || j.transactions)) || [];
      for (const row of list) {
        const at = Date.parse(row && row.updated_at);
        if (Number.isFinite(at) && at < since) continue;
        rows.push(module.exports.normalize(row));
      }
      // The next page is the one the API names; anything else ends it.
      const next = Number(j && j.meta && j.meta.next_page);
      page = Number.isInteger(next) && next > page ? next : 0;
    }
    return rows;
  },
};
