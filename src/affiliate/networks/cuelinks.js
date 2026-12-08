/**
 * CUELINKS (cuelinks.com) — one publisher id wraps any partner it runs a
 * campaign for: https://linksredirect.com/?cid=…&subid=<click>&url=<page>.
 *
 * Env: CUELINKS_CID (links), CUELINKS_API_KEY (the nightly reconcile),
 * CUELINKS_SUBID_PARAM (default "subid"), CUELINKS_API_URL (default the v3
 * transactions endpoint).
 * Postback: dashboard → Transaction Update webhook →
 *   /cashback/cuelinks/hook/<CASHBACK_HOOK_SECRET>
 * Statuses: pending, validated, payable, invoice_raised, paid, rejected.
 *
 * A purchase is filed under Cuelinks' transaction_id and credited at its
 * commission, in the webhook and in the transactions API alike
 * (cashback/service.js FIXED); never under "id" or at "user_commission".
 */
const { env } = require("./common");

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
  /** Transactions changed since [since] (ms), as raw rows for readReport. */
  async pull({ since, fetchFn = fetch }) {
    const key = env("CUELINKS_API_KEY");
    if (!key) return [];
    const base = env("CUELINKS_API_URL") || "https://www.cuelinks.com/api/v3/transactions";
    const rows = [];
    for (let page = 1; page <= 20; page++) {
      const u = new URL(base);
      u.searchParams.set("updated_since", new Date(since).toISOString());
      u.searchParams.set("page", String(page));
      u.searchParams.set("per_page", "100");
      const r = await fetchFn(u, { headers: { Authorization: `Token ${key}`, Accept: "application/json" } });
      if (!r.ok) throw new Error(`cuelinks transactions ${r.status}`);
      const j = await r.json();
      const list = Array.isArray(j) ? j : (j.transactions || j.data || []);
      rows.push(...list);
      if (list.length < 100) break;
    }
    return rows;
  },
};
