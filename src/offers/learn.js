/**
 * INTERESTS LEARNED AUTOMATICALLY (owner, 2026-12-07: "I want everything
 * automated").
 *
 * Two sources, both cheap (no AI call) and both on our server:
 *   1. What the user says to the assistant: a clear shopping or trip intent
 *      ("I want to buy running shoes", "looking for a 1.5 ton AC",
 *      "planning a trip to Goa") files "running shoes" under Fashion.
 *   2. What they add to their shopping list that is not groceries
 *      (clothes, electronics, beauty, home, books, gifts).
 *
 * Each becomes an interest with source "auto": shown in the app, deletable,
 * and never learned again once deleted (store.addInterest checks).
 * Nothing sensitive is ever learned (store.SENSITIVE), and nothing at all
 * when the user has turned Personalised Offers off.
 */
const store = require("./store");

const INTENT = new RegExp(
  "\\b(?:i\\s+(?:want|need|wanna|would like)\\s+(?:to\\s+(?:buy|get|order|purchase)\\s+)?|" +
  "(?:i'?m|i am|we are|we're)\\s+(?:looking for|shopping for|planning to (?:buy|get)|thinking of buying|searching for)\\s+|" +
  "(?:buy|order|purchase|get)\\s+me\\s+|" +
  "(?:where|how)\\s+(?:can|do|should)\\s+i\\s+(?:buy|get)\\s+|" +
  "(?:show me|find me|suggest|recommend)\\s+(?:some\\s+|a\\s+|an\\s+|good\\s+|the best\\s+|best\\s+)*|" +
  "(?:compare prices?|price|prices|cost)\\s+(?:of|for)\\s+|" +
  "(?:best|good|cheap|cheapest)\\s+(?=\\w+\\s+(?:under|below|within|for))|" +
  "(?:buy|order|purchase)\\s+)" +
  "(?:(?:a|an|the|some|new|me|my|good|nice)\\s+)*" +
  "([a-z0-9][a-z0-9 .\\-]{1,60})",
  "i"
);

const TRIP = /\b(?:trip|travel(?:l?ing)?|holiday|holidays|vacation|flying|flight|flights|hotel|hotels|going on a trip)\s+(?:to|in|at|for)\s+([a-z][a-z .]{1,30})/i;
/** Places that are not a trip ("travelling to the office"). */
const NOT_A_PLACE = /^(?:office|work|home|school|college|bed|gym|market|shop|hospital|clinic|temple|church|mosque|bank|the city|town|my|our|his|her|their|a|an|the|two|three|few|some|days?|weeks?|months?|weekend|night)$/i;

/** Words that end the thing being bought ("shoes under 3000" → "shoes"). */
const STOP = /\s+(?:under|below|within|for|from|on|in|at|with|by|before|after|today|tomorrow|this|next|and|or|but|please|online|which|that|so|because|to|around|near|rs|₹)\b.*$/i;
const NOT_A_THING = /^(?:it|this|that|them|something|anything|one|some|help|to|a|an|the|me|you|time|money|cash|leave|rest|sleep|food|water|tea|coffee|lunch|dinner|breakfast|reminder|reminders|alarm|call|message|ride|cab|taxi|auto|uber|ola|news|weather|update|updates|information|info|details)$/i;

/** Topic of a thing, by its words. First match wins. */
const TOPIC_WORDS = [
  ["vehicles", /\b(bike|scooter|scooty|motorcycle|car|helmet|tyre|tire|ev|activa|bullet)\b/],
  ["electronics", /\b(samsung|oneplus|redmi|xiaomi|pixel|vivo|oppo|realme|iqoo|motorola|nothing phone|sony|boat|jbl|lenovo|dell|hp|asus|acer|lg|phone|mobile|iphone|smartphone|laptop|macbook|tv|television|headphones?|earphones?|earbuds|airpods|buds|speaker|smartwatch|watch|camera|ac|air conditioner|fridge|refrigerator|washing machine|microwave|monitor|keyboard|mouse|printer|router|powerbank|power bank|charger|ipad|console|playstation|xbox|geyser|cooler|inverter)\b/],
  ["sports", /\b(cricket|bat|football|badminton|racket|racquet|cycle|bicycle|gym|yoga mat|dumbbells?|treadmill|protein|tracksuit|jersey|skates?)\b/],
  ["fashion", /\b(shoes?|sneakers?|sandals?|slippers?|heels|boots|shirt|t-?shirt|tshirt|jeans|trousers|pants|kurta|kurti|saree|sari|lehenga|dress|dresses|jacket|hoodie|sweater|blazer|suit|tie|bag|handbag|backpack|wallet|belt|sunglasses|jewellery|jewelry|earrings|necklace|ring|clothes|clothing)\b/],
  ["beauty", /\b(lipstick|perfume|deodorant|deo|serum|moisturi[sz]er|sunscreen|face wash|facewash|shampoo|conditioner|makeup|make-up|foundation|kajal|eyeliner|nail polish|trimmer|shaver|hair dryer|straightener|skincare|skin care)\b/],
  ["home", /\b(sofa|bed|mattress|pillow|bedsheet|curtains?|chair|table|desk|wardrobe|almirah|cookware|pressure cooker|cooker|mixer|grinder|kettle|air fryer|airfryer|lamp|fan|vacuum|purifier|water purifier|bottle|lunch box|dinner set|furniture|decor|carpet|rug)\b/],
  ["books", /\b(book|books|novel|kindle|course|notebook)\b/],
  ["gifts", /\b(gift|gifts|flowers|bouquet|cake|hamper)\b/],
  ["movies", /\b(movie|movies|film|concert|show|tickets?|event)\b/],
];

/** Shopping list categories (shopping/normalize.js) that tell an interest. */
const CATEGORY_TOPIC = {
  clothing_footwear: "fashion",
  electronics_accessories: "electronics",
  personal_care_beauty: "beauty",
  home_kitchen: "home",
  stationery_books: "books",
  gifts: "gifts",
};

function tidy(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[?!,;:"“”()]+.*$/, "")
    .replace(STOP, "")
    .replace(/^(?:a|an|the|some|new|me|my|good|nice|best|cheap)\s+/, "")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .slice(0, 4)
    .join(" ");
}

function topicOf(thing) {
  const t = ` ${String(thing || "").toLowerCase()} `;
  // Plurals too: "sarees", "earrings", "speakers".
  const singular = t.replace(/(\w{3,})(?:es|s)\b/g, "$1");
  for (const [topic, re] of TOPIC_WORDS) if (re.test(t) || re.test(singular)) return topic;
  return null;
}

/** "Running Shoes" from "running shoes". */
function title(s) {
  return String(s || "").replace(/\b([a-z])/g, (m) => m.toUpperCase()).replace(/\bAc\b/, "AC").replace(/\bTv\b/, "TV").replace(/\bI(p)(hone|ad)\b/, "iP$2");
}

/**
 * What a sentence says the user wants, or null:
 *   { topic, detail } — detail is a few words, e.g. "running shoes".
 */
function fromText(text) {
  const s = String(text || "").slice(0, 400);
  if (!s.trim() || store.sensitive(s)) return null;
  const trip = s.match(TRIP);
  if (trip) {
    const place = tidy(trip[1]);
    if (place && !NOT_A_THING.test(place) && !NOT_A_PLACE.test(place) && place.length >= 3) {
      return { topic: "travel", detail: title(place) };
    }
  }
  const m = s.match(INTENT);
  if (!m) return null;
  const thing = tidy(m[1]);
  if (!thing || thing.length < 2 || NOT_A_THING.test(thing)) return null;
  const topic = topicOf(thing);
  if (!topic) return null;
  return { topic, detail: title(thing) };
}

/** Fire and forget: never slows or breaks a turn. */
function fromTurn(userId, text) {
  const hit = fromText(text);
  if (!hit) return Promise.resolve(null);
  return store.addInterest(userId, { ...hit, source: "auto" })
    .then(async (i) => { await picture(userId, i); return i; })
    .catch(() => null);
}

/**
 * Its photo starts now, so the card has it by the time Home opens: the
 * same picture the card will ask for (men's, women's or for anyone).
 */
async function picture(userId, i) {
  try {
    if (!i || !i.detail) return;
    const gender = require("./gender");
    const g = await gender.ofUser(userId);
    const who = gender.forUser(i.detail, i.topic, g);
    if (gender.fits(g, who.g)) require("./images").want(i.detail, i.topic, who.g);
  } catch (_) { /* a picture is never worth an error */ }
}

/** Non-grocery items added to the shopping list. */
async function fromItems(userId, items) {
  const out = [];
  for (const it of (Array.isArray(items) ? items : []).slice(0, 10)) {
    const topic = CATEGORY_TOPIC[it && it.category];
    if (!topic) continue;
    const detail = title(tidy(`${it.name || ""}`));
    if (!detail || store.sensitive(`${it.name} ${it.details || ""}`)) continue;
    try {
      const i = await store.addInterest(userId, { topic, detail, source: "auto" });
      await picture(userId, i);
      out.push(i);
    } catch (_) { /* off, refused or a repeat: nothing to learn */ }
  }
  return out;
}

module.exports = { fromText, fromTurn, fromItems, topicOf, tidy, title, CATEGORY_TOPIC };
