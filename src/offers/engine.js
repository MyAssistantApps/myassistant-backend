/**
 * WHICH OFFERS TO SHOW — matched on our server, never sent out.
 *
 * FOR YOU ONLY (owner, 2026-12-07: "just personal things is enough"): the
 * Offers screen and the home cards show the person's own offers and
 * nothing else. With Personalised Offers on (the default):
 *   - a birthday or anniversary in the next 7 days → a gift store, with
 *     the reason shown ("Ravi's birthday is in 3 days");
 *   - each interest (learned automatically or added) → the best store for
 *     it, opened on a search for THAT item ("running shoes" at Myntra):
 *     `target`, which /go/<store>?url= wraps in our tracking.
 * Every offer carries label "Partner Offer" and opens through /go/<store>,
 * so the store and network see only an anonymous click id.
 *
 * NEVER PERSONALISED: medicines and insurance (health and regulated
 * financial products), whatever the profile says.
 */
const merchants = require("../affiliate/merchants");
const store = require("./store");
const images = require("./images");

const LABEL = "Partner Offer";
const NEVER_PERSONAL = new Set(["Medicines", "Insurance"]);
const GIFT_STORES = ["fnp", "igp"];
/** People who belong to a practice, not to the user's own life. */
const PRACTICE_KINDS = ["patient", "client", "customer", "student", "lead"];

/**
 * WHERE TO BUY IT (owner, 2026-12-07: "open another page in the app with
 * multiple options of our affiliate links"). The stores that sell this
 * kind of thing, each with a search for it on its own site: stores that
 * earn us a commission first, cashback ones first among those, then the
 * topic's usual order. The app lists them; each opens through /go.
 */
const OPTIONS = {
  fashion: ["myntra", "ajio", "amazonfashion", "flipkart", "tatacliq"],
  beauty: ["nykaa", "purplle", "amazon", "flipkart"],
  electronics: ["amazon", "flipkart", "croma", "reliancedigital", "tatacliq"],
  home: ["amazon", "flipkart", "tatacliq"],
  books: ["amazon", "flipkart"],
  sports: ["amazon", "flipkart", "myntra", "ajio"],
  vehicles: ["amazon", "flipkart"],
  travel: ["booking", "makemytrip", "goibibo", "agoda"],
  gifts: ["fnp", "igp", "amazon"],
  movies: ["bookmyshow"],
  groceries: ["bigbasket", "amazon"],
};
/** Kinds where a store without a search is still worth opening. */
const HOME_PAGE_OK = new Set(["travel", "movies"]);

function storeOptions(topic, words, cb, first = null) {
  const ids = [...new Set([...(first ? [first] : []), ...(OPTIONS[topic] || ["amazon", "flipkart"])])];
  const out = [];
  for (const id of ids) {
    const m = merchants.BY_ID.get(id);
    if (!m || NEVER_PERSONAL.has(m.category)) continue;
    const target = words ? merchants.searchUrl(m, words) : null;
    if (!target && !HOME_PAGE_OK.has(topic) && words) continue;
    out.push({
      id: m.id, name: m.name, color: m.color || "", target: target || "",
      earns: merchants.trackedUrl(m).tracked, cashback: cb.has(m.id),
    });
  }
  // Earning stores first, cashback first among them; otherwise as listed.
  return out
    .map((o, i) => ({ o, i }))
    .sort((a, b) => (b.o.earns - a.o.earns) || (b.o.cashback - a.o.cashback) || (a.i - b.i))
    .map((x) => x.o)
    .slice(0, 5);
}

function card(m, { key, title, body, reason = "", personal = false, cashback = false, target = "", topic = "", item = "", words = "", cb = new Map() }) {
  // A photo of the item (images.js): made once in the background the
  // first time anyone wants it; "" until then.
  const image = item ? images.pathFor(item, topic) : "";
  if (item && !image) images.want(item, topic);
  return {
    image,
    // The words searched at each store ("watches for men").
    query: words,
    stores: storeOptions(topic, words, cb, m.id),
    key, label: LABEL, personal, title, body, reason, topic,
    merchant: { id: m.id, name: m.name, color: m.color || "", category: m.category },
    cashback,
    // A search on the store's own site for this item; the app opens it
    // through /go/<store>?url= so our tracking is added on the server.
    target: target || "",
  };
}

/** Which stores suit a topic first (all must also be in its categories). */
const PREFER = {
  electronics: ["amazon", "flipkart", "croma", "reliancedigital"],
  home: ["amazon", "flipkart"],
  books: ["amazon", "flipkart"],
  sports: ["amazon", "flipkart", "myntra"],
  vehicles: ["amazon", "flipkart"],
  fashion: ["myntra", "ajio", "amazonfashion", "tatacliq"],
  beauty: ["nykaa", "purplle"],
  travel: ["booking", "makemytrip", "goibibo"],
  gifts: ["fnp", "igp"],
};

/** Days from today (local) to the next month/day; 0 = today. */
function daysUntil(month, day, now, tzOffsetMin) {
  const local = new Date(now + tzOffsetMin * 60_000);
  const y = local.getUTCFullYear();
  const today = Date.UTC(y, local.getUTCMonth(), local.getUTCDate());
  let next = Date.UTC(y, month - 1, day);
  if (next < today) next = Date.UTC(y + 1, month - 1, day);
  return Math.round((next - today) / 86_400_000);
}

async function upcomingDates(uid, { now = Date.now(), tzOffsetMin = 330, within = 7 } = {}) {
  let rows = [];
  try {
    rows = await require("../db").query(
      // The user's own people only: a doctor's patients, an advocate's
      // clients and a business's customers are never used for offers.
      `SELECT pd.month, pd.day, pd.label, c.name FROM person_dates pd JOIN clients c ON c.id = pd.person_id
        WHERE pd.user_id = $1 AND c.user_id = $1 AND COALESCE(c.archived, 0) = 0
          AND COALESCE(c.kind, 'other') NOT IN (${PRACTICE_KINDS.map((k) => `'${k}'`).join(",")})`, [uid]);
  } catch (_) { return []; }
  return rows
    .map((r) => ({ name: String(r.name || "").slice(0, 60), label: r.label || "birthday",
      days: daysUntil(Number(r.month), Number(r.day), now, tzOffsetMin) }))
    .filter((r) => r.name && r.days >= 0 && r.days <= within)
    .sort((a, b) => a.days - b.days);
}

/**
 * FASHION FIRST (owner, 2026-12-07: "first show the fashions, dresses and
 * all ... based on their interest we can alter that"). Until enough is
 * known about the user, the row is filled with fashion for them: by the
 * gender on their profile when it is on, a mix otherwise. Their own
 * interests always come first and push these out.
 * [title, store, search words, what the photo shows]
 */
const STARTERS = {
  // Interleaved on purpose, so the sliding row shows clothes, shoes,
  // beauty, gadgets and home in turn rather than six dresses.
  female: [
    ["Dresses", "myntra", "dresses for women", "a women's summer dress", "fashion"],
    ["Heels", "ajio", "heels for women", "a pair of women's block heels", "fashion"],
    ["Makeup", "nykaa", "makeup kit", "a makeup kit with lipsticks, palette and brushes", "beauty"],
    ["Kurtis", "myntra", "kurtis for women", "a women's printed cotton kurti", "fashion"],
    ["Handbags", "myntra", "handbags for women", "a women's leather handbag", "fashion"],
    ["Smartwatches", "flipkart", "smartwatch for women", "a rose-gold smartwatch", "electronics"],
    ["Sarees", "ajio", "sarees", "a silk saree", "fashion"],
    ["Sneakers", "myntra", "sneakers for women", "a pair of women's white sneakers", "fashion"],
    ["Skincare", "nykaa", "skincare", "skincare bottles: serum, moisturiser and sunscreen", "beauty"],
    ["Earrings", "myntra", "earrings for women", "a pair of gold-tone earrings", "fashion"],
    ["Perfumes", "nykaa", "perfume for women", "a perfume bottle for women", "beauty"],
    ["Earbuds", "amazon", "wireless earbuds", "wireless earbuds in their case", "electronics"],
    ["Kitchen", "amazon", "kitchen appliances", "a modern kitchen mixer grinder", "home"],
    ["Home Decor", "amazon", "home decor", "home decor: a vase, cushions and a lamp", "home"],
  ],
  male: [
    ["Shirts", "myntra", "shirts for men", "a men's casual cotton shirt", "fashion"],
    ["Sneakers", "myntra", "sneakers for men", "a pair of men's white sneakers", "fashion"],
    ["Smartphones", "amazon", "smartphones", "a modern smartphone", "electronics"],
    ["Jeans", "ajio", "jeans for men", "a pair of men's blue jeans", "fashion"],
    ["Watches", "myntra", "watches for men", "a men's analog wrist watch", "fashion"],
    ["Trimmers", "amazon", "beard trimmer", "a men's beard trimmer", "beauty"],
    ["T-Shirts", "ajio", "t-shirts for men", "a men's plain crew-neck t-shirt", "fashion"],
    ["Formal Shoes", "myntra", "formal shoes for men", "a pair of men's brown leather formal shoes", "fashion"],
    ["Earbuds", "amazon", "wireless earbuds", "wireless earbuds in their case", "electronics"],
    ["Kurtas", "myntra", "kurtas for men", "a men's festive kurta", "fashion"],
    ["Perfumes", "myntra", "perfume for men", "a perfume bottle for men", "beauty"],
    ["Backpacks", "myntra", "backpacks", "a men's laptop backpack", "fashion"],
    ["Sunglasses", "myntra", "sunglasses for men", "a pair of men's aviator sunglasses", "fashion"],
    ["Sports Gear", "amazon", "sports and fitness", "fitness gear: dumbbells, a yoga mat and a bottle", "sports"],
  ],
};
STARTERS.any = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
  .map((i) => (i % 2 ? STARTERS.male : STARTERS.female)[Math.floor(i / 2)]);
/** The row is filled to this many with these picks. */
const MIN_CARDS = 12;

async function genderOf(uid) {
  try {
    const r = await require("../db").one("SELECT gender FROM users WHERE id = $1", [uid]);
    const g = String((r && r.gender) || "").toLowerCase();
    return g === "female" || g === "male" ? g : "any";
  } catch (_) {
    return "any";
  }
}

function when(days) {
  return days === 0 ? "today" : days === 1 ? "tomorrow" : `in ${days} days`;
}

async function cashbackStores() {
  try {
    return new Map((await require("../cashback/service").stores()).map((s) => [s.id, s]));
  } catch (_) {
    return new Map();
  }
}

/**
 * Stores of these categories, best first: cashback, then earning, then
 * able to search for the item, then the topic's usual stores.
 */
function storesIn(categories, cb, { topic = "", detail = "" } = {}) {
  const cats = new Set(categories);
  const pref = PREFER[topic] || [];
  const rank = (id) => (pref.includes(id) ? pref.indexOf(id) : pref.length);
  return merchants.MERCHANTS
    .filter((m) => cats.has(m.category) && !NEVER_PERSONAL.has(m.category))
    .map((m) => ({
      m, earns: merchants.trackedUrl(m).tracked, cb: cb.has(m.id),
      search: Boolean(detail && merchants.searchUrl(m, detail)),
    }))
    .sort((a, b) => (b.cb - a.cb) || (b.earns - a.earns) || (b.search - a.search) || (rank(a.m.id) - rank(b.m.id)))
    .map((x) => x.m);
}

/**
 * The offers for one person, best first, at most [limit].
 * { personal: bool, offers: [...] }
 */
async function forUser(userId, { tzOffsetMin = 330, now = Date.now(), limit = 14, general = false } = {}) {
  const uid = Number(userId);
  const personal = await store.allowed(uid);
  const cb = await cashbackStores();
  const out = [];
  const seen = new Set();
  const push = (o) => {
    if (out.length >= limit || seen.has(o.key)) return;
    seen.add(o.key);
    out.push(o);
  };

  if (personal) {
    for (const d of await upcomingDates(uid, { now, tzOffsetMin })) {
      const m = merchants.BY_ID.get(GIFT_STORES[out.length % GIFT_STORES.length]);
      if (!m) continue;
      push(card(m, {
        key: `date:${d.name}:${d.label}`, personal: true, cashback: cb.has(m.id), topic: "gifts", item: "gift",
        title: `A Gift for ${d.name}`,
        body: `On ${m.name}`,
        reason: `${d.label.charAt(0).toUpperCase()}${d.label.slice(1)} ${when(d.days)}`,
        target: merchants.searchUrl(m, `${d.label} gifts`) || "",
        words: `${d.label} gifts`, cb,
      }));
    }
    for (const i of await store.interests(uid)) {
      const topic = store.TOPICS[i.topic];
      if (!topic) continue;
      const m = storesIn(topic.categories, cb, { topic: i.topic, detail: i.detail })[0];
      if (!m) continue;
      const what = i.detail || topic.name;
      push(card(m, {
        key: `interest:${i.id}`, personal: true, cashback: cb.has(m.id), topic: i.topic, item: what,
        title: what,
        body: cb.has(m.id) ? `On ${m.name}, with cashback` : `On ${m.name}`,
        reason: i.source === "auto"
          ? "You mentioned this"
          : "You added this",
        target: (i.detail && merchants.searchUrl(m, i.detail)) || "",
        words: i.detail || "", cb,
      }));
    }
  }

  // Fashion first, until their own interests fill the row. The gender on
  // the profile is used only while Personalised Offers is on.
  if (out.length < MIN_CARDS) {
    const g = personal ? await genderOf(uid) : "any";
    for (const [title, storeId, words, photo, topic] of STARTERS[g] || STARTERS.any) {
      if (out.length >= MIN_CARDS) break;
      const m = merchants.BY_ID.get(storeId);
      if (!m) continue;
      push(card(m, {
        key: `starter:${g}:${title.toLowerCase()}`, cashback: cb.has(m.id), topic, item: photo,
        title, body: `On ${m.name}`, reason: "Trending now",
        target: merchants.searchUrl(m, words) || "",
        words, cb,
      }));
    }
  }

  if (!general) return { personal, offers: out };
  // The same for everyone (the assistant's my_offers only, when nothing
  // personal is known): stores that earn, cashback first.
  const everyone = merchants.MERCHANTS
    .filter((m) => !NEVER_PERSONAL.has(m.category) && merchants.trackedUrl(m).tracked)
    .sort((a, b) => cb.has(b.id) - cb.has(a.id));
  for (const m of everyone) {
    push(card(m, {
      key: `store:${m.id}`, cashback: cb.has(m.id),
      title: `Shop at ${m.name}`,
      body: cb.has(m.id) ? `Earn cashback on ${m.category.toLowerCase()} from ${m.name}.` : `${m.category} from ${m.name}.`,
    }));
  }
  return { personal, offers: out };
}

/**
 * The one offer for the daily briefing: personal ones only, and only with
 * consent. Null otherwise. Rotates through the day's offers by date.
 */
async function dailyOffer(userId, { tzOffsetMin = 330, now = Date.now() } = {}) {
  if (!(await store.allowed(userId))) return null;
  const { offers } = await forUser(userId, { tzOffsetMin, now, limit: 6 });
  const mine = offers.filter((o) => o.personal);
  if (!mine.length) return null;
  const day = Math.floor((now + tzOffsetMin * 60_000) / 86_400_000);
  // A date-based offer (a birthday soon) always wins over rotation.
  return mine[0].key.startsWith("date:") ? mine[0] : mine[day % mine.length];
}

module.exports = { forUser, dailyOffer, daysUntil, upcomingDates, LABEL, NEVER_PERSONAL, STARTERS, MIN_CARDS };
