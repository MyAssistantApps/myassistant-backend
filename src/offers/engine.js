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
const gender = require("./gender");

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

function card(m, { key, title, body, reason = "", personal = false, cashback = false, target = "", topic = "", item = "", words = "", g = "u", cb = new Map(), action = "", pic = "" }) {
  // A photo of the item (images.js): made once in the background the
  // first time anyone wants it; "" until then. Its key includes who it is
  // for, so a men's card never shows a women's photo.
  const image = pic || (item ? images.pathFor(item, topic, g) : "");
  if (item && !image) images.want(item, topic, g);
  return {
    image,
    // Who the pick is for: "m", "f" or "u" (gender.js).
    gender: g,
    // "set_gender": the card asks the user to set their gender.
    // "opt_in": the card turns Personalised Offers on (PUT /offers/consent).
    action,
    // The words searched at each store ("watches for men").
    query: words,
    stores: m ? storeOptions(topic, words, cb, m.id) : [],
    key, label: LABEL, personal, title, body, reason, topic,
    merchant: m ? { id: m.id, name: m.name, color: m.color || "", category: m.category } : null,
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
 * FASHION FIRST, FOR THEM (owner, 2026-12-07 and 2026-12-08: "first show
 * the fashions ... if the user is male, only male things; if female, only
 * female things"). Until enough is known about the user, the row is filled
 * with these picks. Each is tagged "m", "f" or "u" (gender.js), and only
 * the ones that fit the profile's gender are shown: men see men's and
 * unisex picks, women see women's and unisex picks, and anyone who has not
 * set a gender sees unisex picks only, with a card asking them to set it.
 * Their own interests always come first and push these out.
 *
 * The order changes every day (two gendered picks, then one for anyone),
 * so the row does not look the same each morning.
 * { t: title, s: store, w: search words, p: what the photo shows, k: topic, g }
 */
const STARTER_ITEMS = [
  // Women's
  { g: "f", t: "Dresses", s: "myntra", w: "dresses for women", p: "a women's summer dress", k: "fashion" },
  { g: "f", t: "Heels", s: "ajio", w: "heels for women", p: "a pair of women's block heels", k: "fashion" },
  { g: "f", t: "Makeup", s: "nykaa", w: "makeup kit for women", p: "a women's makeup kit with lipsticks, palette and brushes", k: "beauty" },
  { g: "f", t: "Kurtis", s: "myntra", w: "kurtis for women", p: "a women's printed cotton kurti", k: "fashion" },
  { g: "f", t: "Handbags", s: "myntra", w: "handbags for women", p: "a women's leather handbag", k: "fashion" },
  { g: "f", t: "Smartwatches", s: "flipkart", w: "smartwatch for women", p: "a women's rose-gold smartwatch", k: "electronics" },
  { g: "f", t: "Sarees", s: "ajio", w: "sarees for women", p: "a women's silk saree, folded", k: "fashion" },
  { g: "f", t: "Sneakers", s: "myntra", w: "sneakers for women", p: "a pair of women's white sneakers", k: "fashion" },
  { g: "f", t: "Skincare", s: "nykaa", w: "skincare for women", p: "women's skincare bottles: serum, moisturiser and sunscreen", k: "beauty" },
  { g: "f", t: "Earrings", s: "myntra", w: "earrings for women", p: "a pair of women's gold-tone earrings", k: "fashion" },
  { g: "f", t: "Perfumes", s: "nykaa", w: "perfume for women", p: "an elegant women's perfume bottle", k: "beauty" },
  { g: "f", t: "Tops", s: "ajio", w: "tops for women", p: "a women's stylish casual top", k: "fashion" },
  { g: "f", t: "Flats", s: "myntra", w: "flats for women", p: "a pair of women's ballet flats", k: "fashion" },
  { g: "f", t: "Ethnic Sets", s: "myntra", w: "ethnic sets for women", p: "a women's kurta set with dupatta", k: "fashion" },
  { g: "f", t: "Haircare", s: "nykaa", w: "haircare for women", p: "women's haircare: shampoo, conditioner and hair oil bottles", k: "beauty" },
  { g: "f", t: "Watches", s: "myntra", w: "watches for women", p: "a women's elegant analog wrist watch", k: "fashion" },
  // Men's
  { g: "m", t: "Shirts", s: "myntra", w: "shirts for men", p: "a men's casual cotton shirt", k: "fashion" },
  { g: "m", t: "Sneakers", s: "myntra", w: "sneakers for men", p: "a pair of men's white sneakers", k: "fashion" },
  { g: "m", t: "Jeans", s: "ajio", w: "jeans for men", p: "a pair of men's blue jeans", k: "fashion" },
  { g: "m", t: "Watches", s: "myntra", w: "watches for men", p: "a men's analog wrist watch", k: "fashion" },
  { g: "m", t: "Trimmers", s: "amazon", w: "beard trimmer for men", p: "a men's beard trimmer", k: "beauty" },
  { g: "m", t: "T-Shirts", s: "ajio", w: "t-shirts for men", p: "a men's plain crew-neck t-shirt", k: "fashion" },
  { g: "m", t: "Formal Shoes", s: "myntra", w: "formal shoes for men", p: "a pair of men's brown leather formal shoes", k: "fashion" },
  { g: "m", t: "Kurtas", s: "myntra", w: "kurtas for men", p: "a men's festive kurta", k: "fashion" },
  { g: "m", t: "Perfumes", s: "myntra", w: "perfume for men", p: "a men's perfume bottle", k: "beauty" },
  { g: "m", t: "Sunglasses", s: "myntra", w: "sunglasses for men", p: "a pair of men's aviator sunglasses", k: "fashion" },
  { g: "m", t: "Chinos", s: "myntra", w: "chinos for men", p: "a pair of men's beige chinos", k: "fashion" },
  { g: "m", t: "Sports Shoes", s: "myntra", w: "sports shoes for men", p: "a pair of men's running shoes", k: "fashion" },
  { g: "m", t: "Smartwatches", s: "flipkart", w: "smartwatch for men", p: "a men's black sports smartwatch", k: "electronics" },
  { g: "m", t: "Wallets", s: "myntra", w: "wallets for men", p: "a men's brown leather wallet", k: "fashion" },
  { g: "m", t: "Belts", s: "myntra", w: "belts for men", p: "a men's leather belt", k: "fashion" },
  { g: "m", t: "Gym Wear", s: "myntra", w: "gym wear for men", p: "men's gym wear: a training t-shirt and shorts", k: "sports" },
  // For anyone
  { g: "u", t: "Smartphones", s: "amazon", w: "smartphones", p: "a modern smartphone", k: "electronics" },
  { g: "u", t: "Earbuds", s: "amazon", w: "wireless earbuds", p: "wireless earbuds in their case", k: "electronics" },
  { g: "u", t: "Kitchen", s: "amazon", w: "kitchen appliances", p: "a modern kitchen mixer grinder", k: "home" },
  { g: "u", t: "Home Decor", s: "amazon", w: "home decor", p: "home decor: a vase, cushions and a lamp", k: "home" },
  { g: "u", t: "Backpacks", s: "amazon", w: "laptop backpacks", p: "a laptop backpack", k: "home" },
  { g: "u", t: "Fitness Gear", s: "amazon", w: "fitness equipment", p: "fitness gear: dumbbells, a yoga mat and a water bottle", k: "sports" },
  { g: "u", t: "Laptops", s: "amazon", w: "laptops", p: "a slim modern laptop", k: "electronics" },
  { g: "u", t: "Speakers", s: "amazon", w: "bluetooth speakers", p: "a portable bluetooth speaker", k: "electronics" },
  { g: "u", t: "Air Fryers", s: "amazon", w: "air fryer", p: "an air fryer", k: "home" },
  { g: "u", t: "Power Banks", s: "amazon", w: "power bank", p: "a slim power bank", k: "electronics" },
  { g: "u", t: "Luggage", s: "amazon", w: "trolley bags", p: "a hard-shell trolley suitcase", k: "home" },
  { g: "u", t: "Bedsheets", s: "amazon", w: "bedsheets", p: "a neatly made bed with a printed bedsheet", k: "home" },
  { g: "u", t: "Books", s: "amazon", w: "bestselling books", p: "a stack of bestselling books", k: "books" },
];

function rotate(list, n) {
  if (!list.length) return list;
  const k = ((n % list.length) + list.length) % list.length;
  return [...list.slice(k), ...list.slice(0, k)];
}

/**
 * The picks for a gender ("m", "f" or "u") on a given day number: two
 * gendered picks, then one for anyone; unisex only when "u".
 */
/** "Men's Belts" and "a belt for men" are the same words: belt. */
function itemWords(text) {
  return String(text || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/)
    .filter((w) => w && !["a", "an", "the", "for", "of", "pair", "men", "mens", "man", "women", "womens", "woman", "s"].includes(w))
    .map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w))
    .sort().join(" ");
}

/**
 * The shipped photo of the SAME item for someone's own interest ("jeans"
 * for a man is the men's Jeans photo). Only an exact item, and only one
 * for the same people or for anyone: a near miss is no photo at all.
 * (2026-12-09: build 266 put a model in a blazer on any men's card that
 * arrived without a photo.)
 */
function shippedPhoto(what, g = "u") {
  const want = itemWords(what);
  if (!want) return "";
  for (const who of g === "u" ? ["u"] : [g, "u"]) {
    const it = STARTER_ITEMS.find((x) => x.g === who && itemWords(x.t) === want);
    const pic = it && images.pathFor(it.p, it.k, it.g);
    if (pic) return pic;
  }
  return "";
}

function startersFor(g, dayNo = 0) {
  const mine = rotate(STARTER_ITEMS.filter((i) => i.g === g && g !== "u"), dayNo);
  const any = rotate(STARTER_ITEMS.filter((i) => i.g === "u"), dayNo);
  if (!mine.length) return any;
  const out = [];
  let a = 0;
  let b = 0;
  while (a < mine.length || b < any.length) {
    for (let j = 0; j < 2 && a < mine.length; j++) out.push(mine[a++]);
    if (b < any.length) out.push(any[b++]);
  }
  return out;
}

/** Legacy view used by tests and admin: the lists by profile gender. */
const STARTERS = {
  female: startersFor("f"),
  male: startersFor("m"),
  any: startersFor("u"),
};
/** The row is filled to this many with these picks. */
const MIN_CARDS = 12;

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
  let state = { personal: false, byDefault: false };
  try { state = await store.consent(uid); } catch (_) { /* treated as off */ }
  const personal = state.personal === true;
  // The profile's gender decides what may be shown, consent or not.
  const g = await gender.ofUser(uid);
  const cb = await cashbackStores();
  const out = [];
  const seen = new Set();
  const push = (o) => {
    if (out.length >= limit || seen.has(o.key)) return;
    seen.add(o.key);
    out.push(o);
  };

  // WHO ARE YOU SHOPPING FOR? FIRST IN THE ROW (laptop review of live build
  // 266, 2026-12-08: an account with no gender saw twelve neutral picks and
  // nothing that asked). Not known yet, or "other": the card that asks for
  // it leads For You and See All, in words that say what it is.
  if (g === "u") {
    push(card(null, {
      key: "profile:gender", action: "set_gender",
      title: "Set Who You Shop For", body: "Choose Male or Female and the picks will suit you.",
      reason: "Tap to choose",
    }));
  }

  // NEVER ASKED YET: one card that turns Personalised Offers on with a tap
  // (review, 2026-12-08: it is off until the person says yes). Not shown
  // again once they have decided either way; the switch stays under
  // Offers & Savings.
  if (!personal && state.byDefault && uid > 0) {
    push(card(null, {
      key: "consent:personal", action: "opt_in",
      title: "Offers Chosen for You", body: "Turn on Personalised Offers to see picks based on what you are shopping for.",
      reason: "Off until you turn it on",
    }));
  }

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
      const what = i.detail || topic.name;
      // "heels" is never shown to a man, a beard trimmer never to a woman.
      const who = gender.forUser(i.detail || "", i.topic, g);
      if (!gender.fits(g, who.g)) continue;
      const m = storesIn(topic.categories, cb, { topic: i.topic, detail: who.words })[0];
      if (!m) continue;
      // Its own photo, else the shipped photo of the same item; a card
      // with neither is left out, as a starter is (every card shown has
      // its photo), unless pictures are being made here.
      const pic = images.pathFor(what, i.topic, who.g) || shippedPhoto(what, who.g);
      if (!pic && !images.genOn() && !images.stubbed()) continue;
      push(card(m, {
        pic,
        key: `interest:${i.id}`, personal: true, cashback: cb.has(m.id), topic: i.topic, item: what, g: who.g,
        title: what,
        body: cb.has(m.id) ? `On ${m.name}, with cashback` : `On ${m.name}`,
        reason: i.source === "auto"
          ? "You mentioned this"
          : "You added this",
        target: (who.words && merchants.searchUrl(m, who.words)) || "",
        words: who.words || "", cb,
      }));
    }
  }

  // Fashion first, until their own interests fill the row; only picks
  // that fit the profile's gender, in a new order each day.
  if (out.length < MIN_CARDS) {
    const dayNo = Math.floor((now + tzOffsetMin * 60_000) / 86_400_000);
    for (const it of startersFor(g, dayNo)) {
      if (out.length >= MIN_CARDS) break;
      if (!gender.fits(g, it.g)) continue;
      const m = merchants.BY_ID.get(it.s);
      if (!m) continue;
      // EVERY PICK SHOWN HAS ITS PHOTO (owner, 2026-12-08: "the smartwatch
      // is not loading, nothing is loading"). The pictures ship with the
      // server (offers/images.js); a pick whose picture is not there yet is
      // left out rather than shown as a blank card.
      if (!images.pathFor(it.p, it.k, it.g) && !images.genOn() && !images.stubbed()) continue;
      push(card(m, {
        key: `starter:${it.g}:${it.t.toLowerCase()}`, cashback: cb.has(m.id), topic: it.k, item: it.p, g: it.g,
        title: it.t, body: `On ${m.name}`, reason: "Trending now",
        target: merchants.searchUrl(m, it.w) || "",
        words: it.w, cb,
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

module.exports = {
  forUser, dailyOffer, daysUntil, upcomingDates, LABEL, NEVER_PERSONAL, STARTERS, STARTER_ITEMS, startersFor, MIN_CARDS, shippedPhoto, itemWords,
};
