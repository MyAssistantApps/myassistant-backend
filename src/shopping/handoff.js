/**
 * THE HAND-OFF — the lines to buy, grouped by the app that fits each one,
 * with that app's search link per line. Shared by the shop_from_list tool
 * and POST /shopping/handoff so both open exactly the same thing.
 *
 *   { type: "shop_handoff",
 *     groups: [{ app, label, pkg, items: [{ id, name, details?, quantity,
 *                unit, amountText, url }] }] }
 *
 * The app opens the first line's url (in `pkg` when installed, else the
 * browser) and offers the next ones one at a time. The user picks and pays
 * in their own app; nothing is ordered or paid from here.
 *
 * OUR TRACKING ON EVERY LINE (2026-12-08): each url goes through
 * affiliate/wrap.js, so a line at a partner we earn on (Myntra, Flipkart,
 * BigBasket…) is our tracked link, its click counted for this user. Such a
 * group's pkg is null: the phone opens the link in the browser, which hands
 * it to the store's app after the redirect — opening the app by package
 * would skip our tracking.
 */
const links = require("./links");
const { wrap } = require("../affiliate/wrap");
const { shoppingPrefs, rememberGroceryApp } = require("./prefs");

/**
 * @returns {{ action, summary, groups, needsGroceryApp, rememberedGroceryApp }}
 *   action is null while a grocery line has no app (ask once, then call
 *   again with groceryApp). Throws {code:"money_app"|"unknown_app"}.
 */
async function buildHandoff(userId, lines, { app = null, groceryApp = null, remember = true, track = true } = {}) {
  const prefs = await shoppingPrefs(userId);
  const p = links.plan(lines, { app, groceryApp, prefs });
  let rememberedGroceryApp = null;

  // ASKED ONCE, REMEMBERED: the grocery app they just named, when none
  // was known and it was used for grocery lines.
  if (remember && !prefs.byKind.grocery && !p.needsGroceryApp.length) {
    const namedKey = groceryApp ? links.resolveApp(groceryApp)
      : app && links.APPS[links.resolveApp(app)]?.kinds.join() === "grocery" ? links.resolveApp(app) : null;
    const usedForGroceries = namedKey && p.groups.some((g) => g.app === links.forKind(namedKey, "grocery"));
    if (usedForGroceries) {
      try {
        if (await rememberGroceryApp(userId, namedKey)) rememberedGroceryApp = links.labelOf(namedKey);
      } catch (e) {
        console.warn("shopping: could not remember the grocery app:", e.message);
      }
    }
  }

  const ready = p.groups.length > 0 && p.needsGroceryApp.length === 0;
  // Only a hand-off that will really open is tracked: a preview (track
  // false) or one still waiting for the grocery app counts no clicks.
  if (ready && track) await trackGroups(userId, p.groups);
  return {
    action: ready ? { type: "shop_handoff", groups: p.groups } : null,
    summary: links.summaryOf(p.groups),
    groups: p.groups,
    needsGroceryApp: p.needsGroceryApp,
    rememberedGroceryApp,
  };
}

/** Each line's url through our tracking; a group with a tracked line opens in the browser. */
async function trackGroups(userId, groups) {
  for (const g of groups) {
    let tracked = false;
    for (const item of g.items) {
      const w = await wrap(item.url, { userId, pkg: g.pkg });
      if (w.tracked) {
        item.url = w.url;
        tracked = true;
      }
    }
    if (tracked) g.pkg = null;
  }
}

module.exports = { buildHandoff };
