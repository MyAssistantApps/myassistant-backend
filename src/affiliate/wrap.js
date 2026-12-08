/**
 * EVERY SHOP LINK THROUGH OUR TRACKING (owner, 2026-12-08: "every place
 * the product opens a shopping merchant must go through our affiliate
 * tracking"). GET /go/:id was the only tracked door; the shopping list's
 * hand-off, the voice tools (open_service_app, order_medicines,
 * book_movie_tickets…) and Price compare built the store's own search link
 * and opened it — often straight in the store's installed app — so a
 * purchase earned us nothing and was never matched to the user.
 *
 * wrap(url) finds the partner whose site the link is on (merchants.js) and
 * asks trackedUrl for our tracked link, exactly as /go/:id does, with its
 * own click id recorded against the user (cashback/store.js). A tracked
 * link comes back with pkg null: launching the installed app by package
 * skips the affiliate redirect, so the phone must open the link itself
 * (Android still hands it to the store's app after the redirect).
 *
 * Anything else — an unknown site, a partner we earn nothing on right now
 * (Blinkit, Swiggy…), Amazon without our Associates tag — comes back
 * unchanged, pkg and all.
 *
 * WRAP NEVER CHANGES WHERE A LINK GOES (review, 2026-12-08). A link tracked
 * through a network may carry only the store's own address, never a search
 * or a product page (merchants.js trackedUrl). Everything that calls wrap
 * asked for one exact page: the search the owner spoke, each line of a
 * shopping list, the product a price comparison found. Sending those to the
 * store's front page instead would open the same page once per shopping
 * line, lose the product that was compared, and make the assistant say it
 * opened something it did not. So when tracking would mean dropping the
 * page, the link comes back unchanged and untracked. A store opened with no
 * page, and Amazon on its own tag, are tracked as before.
 */
const merchants = require("./merchants");

function hostOf(u) {
  return u.hostname.toLowerCase().replace(/^www\./, "");
}

/**
 * The partner whose site [url] is on, or null. https only; the link's host
 * must be the partner's host or a subdomain of it. When several partners
 * share a host (Amazon and Amazon Fashion), the one whose path the link is
 * under wins, else the one at the site's root.
 */
function merchantFor(url) {
  let u;
  try {
    u = new URL(String(url || ""));
  } catch (_) {
    return null;
  }
  if (u.protocol !== "https:") return null;
  const host = hostOf(u);
  let best = null;
  let bestLen = -1;
  for (const m of merchants.MERCHANTS) {
    let mu;
    try {
      mu = new URL(m.url);
    } catch (_) {
      continue;
    }
    const mh = hostOf(mu);
    if (host !== mh && !host.endsWith("." + mh)) continue;
    const base = mu.pathname.replace(/\/+$/, "");
    const under = base === "" || u.pathname === base || u.pathname.startsWith(base + "/");
    if (!under) continue;
    if (base.length > bestLen) {
      best = m;
      bestLen = base.length;
    }
  }
  return best;
}

const toUserId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

/**
 * The tracked form of [url] when we earn on it, synchronously, without
 * recording the click; { url, pkg, tracked, merchant, network, clickId }.
 * Call recordClick() with what it returns (wrap() below does both).
 */
function wrapSync(url, { pkg = null } = {}) {
  const same = { url, pkg, tracked: false, merchant: null, network: "", clickId: null };
  const m = merchantFor(url);
  if (!m) return same;
  const cashback = require("../cashback/store");
  const clickId = cashback.newClickId();
  let out;
  try {
    out = merchants.trackedUrl(m, url, { clickId });
  } catch (_) {
    return same;
  }
  if (!out || !out.tracked || !out.url) return { ...same, merchant: m.id };
  // Tracked only by giving up the page asked for: not here (see above).
  if (out.landing === "home") return { ...same, merchant: m.id };
  return { url: out.url, pkg: null, tracked: true, merchant: m.id, network: out.network || "", clickId };
}

/** Counts the click a wrapSync() made (never throws). */
async function recordClick(w, { userId } = {}) {
  if (!w || !w.tracked || !w.merchant) return;
  try {
    await require("../cashback/store").recordClick({
      userId: toUserId(userId),
      merchant: w.merchant,
      tracked: true,
      network: w.network,
      clickId: w.clickId,
    });
  } catch (_) { /* a click not counted never stops the link opening */ }
}

/**
 * @returns {Promise<{url, pkg, tracked, merchant}>} [url] with our tracking
 *   and pkg null when we earn on it (the click recorded for [userId]);
 *   otherwise [url] and [pkg] unchanged.
 */
async function wrap(url, { userId = null, pkg = null } = {}) {
  const w = wrapSync(url, { pkg });
  await recordClick(w, { userId });
  return { url: w.url, pkg: w.pkg, tracked: w.tracked, merchant: w.merchant };
}

/**
 * A fulfillment/deeplinks.js link with our tracking. [build](platform)
 * returns a builder's { url, precision, note } (deeplinks.shop, .food,
 * .movie…): it is built once as plain https and wrapped; when tracked,
 * that tracked https link is used as is (never an intent:// into the
 * store's app, which would skip it); otherwise the builder's usual link
 * for [platform] is returned untouched. Null when the builder gives none.
 */
async function wrapLink(build, { userId = null, platform } = {}) {
  const web = build(undefined);
  if (!web || !web.url) return web || null;
  const w = await wrap(web.url, { userId });
  if (w.tracked) return { ...web, url: w.url, tracked: true };
  return build(platform);
}

module.exports = { wrap, wrapSync, recordClick, merchantFor, wrapLink };
