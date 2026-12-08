/**
 * WHO A PICK IS FOR (owner, 2026-12-08: "If the user is male, only suggest
 * male shopping things. If female, only female things. Images too. Heels
 * are not for males.").
 *
 * Every suggested item is "m" (men's), "f" (women's) or "u" (for anyone).
 * The profile's gender (given at sign-up, changeable under You) decides
 * what may be shown, on every path that suggests a product: the For You
 * row, See All, the store list, the assistant's my_offers and the daily
 * briefing. It is basic profile information, so it applies whether or not
 * Personalised Offers is on.
 *
 *   male   → "m" and "u" only
 *   female → "f" and "u" only
 *   unset or "other" → "u" only (and a card asking them to set it)
 *
 * Search words and photos follow the same tag: a men's pick searches
 * "running shoes for men" and its photo is a men's photo, cached under a
 * key that includes the gender, so a men's card can never show a
 * women's picture.
 */

/*
 * WHOLE WORDS, AND ONLY WORDS THAT SETTLE IT (review, 2026-12-08).
 *
 * The first lists took any word that leaned one way. "kurta" was on the
 * men's list, so a woman who said she wanted a kurta never saw one; "lady"
 * was on the women's, so "lady finger" (okra) became a women's item and a
 * man never saw his own shopping list's suggestion. Two rules now:
 *
 *  1. WHO IT IS FOR, WHEN THE WORDS SAY SO: "men's kurta", "kurta for
 *     women", "gents' watch", "for her". That settles it. Words that only
 *     look like it do not count: "lady finger" and "ladies' finger" are a
 *     vegetable; "male to female adapter" names a plug.
 *  2. OTHERWISE, ONLY THINGS MADE FOR ONE AND NOT THE OTHER: a saree, a
 *     kurti, heels, lipstick; a sherwani, a beard trimmer, aftershave.
 *     Anything both wear or use (a kurta, a tie, a trimmer, a clutch, a
 *     dress shirt) is for anyone, and the profile decides the search words
 *     (forUser: "kurta for women").
 */

/** Phrases that carry a gendered word and are not about who it is for. */
const NOT_ABOUT_PEOPLE = new RegExp([
  "\\blad(?:y|ies)['’]?s?[ -]?fingers?\\b", "\\bladyfingers?\\b", "\\blady ?bugs?\\b", "\\blady ?birds?\\b",
  "\\b(?:male|female)[ -]to[ -](?:male|female)\\b", "\\b(?:male|female) (?:connector|adapter|adaptor|plug|socket|pin|header|thread|jack|coupler)s?\\b",
  "\\bman ?made\\b", "\\bboys? ?and ?girls?\\b", "\\bhis ?(?:and|&|n) ?hers?\\b",
].join("|"), "gi");

/** The words say it is for women. */
const FOR_WOMEN = /\b(?:wom[ae]n(?:['’]?s)?|womens|ladies(?:['’])?|lady['’]s|girls?(?:['’]s?)?|female|for her|for (?:my )?(?:wife|mother|mom|mum|sister|daughter|girlfriend))\b/i;
/** The words say it is for men. */
const FOR_MEN = /\b(?:m[ae]n(?:['’]?s)?|mens|gents?(?:['’]s?)?|gentlem[ae]n(?:['’]?s)?|boys?(?:['’]s?)?|male|for him|for (?:my )?(?:husband|father|dad|brother|son|boyfriend))\b/i;

/** Things made for women (nothing a man also buys for himself). */
const FEMALE = new RegExp(
  "\\b(" + [
    "sarees?", "saris?", "kurtis?", "lehengas?", "salwars?", "dupattas?", "anarkalis?", "blouses?", "skirts?",
    "gowns?", "nighties?", "maternity", "lingerie", "bras?", "leggings",
    // A dress, not a dress shirt or dress shoes.
    "dress(?:es)?(?! (?:shirts?|shoes?|pants?|trousers?|socks?|watch(?:es)?|materials?|codes?))",
    "heels?", "stilettos?", "wedge (?:heels?|sandals?)", "ballerinas?", "handbags?", "purses?", "clutch (?:bags?|purses?)",
    "makeup", "make up", "lipsticks?", "mascara", "eyeliner", "kajal", "eyeshadows?", "nail polish",
    "earrings?", "jhumkas?", "bangles?", "anklets?", "mangalsutras?", "necklaces?", "hair straighteners?", "epilators?",
  ].join("|") + ")\\b", "i");

/** Things made for men. */
const MALE = new RegExp(
  "\\b(" + [
    "beards?", "beard trimmers?", "aftershave", "shaving (?:cream|foam|gel|kits?|brush(?:es)?)",
    "sherwanis?", "dhotis?", "lungis?", "neckties?", "cufflinks?", "boxers?", "boxer shorts",
  ].join("|") + ")\\b", "i");

/** Profile gender → "m" | "f" | "u". */
function fromProfile(g) {
  const v = String(g || "").trim().toLowerCase();
  return v === "male" ? "m" : v === "female" ? "f" : "u";
}

async function ofUser(uid) {
  try {
    const r = await require("../db").one("SELECT gender FROM users WHERE id = $1", [Number(uid)]);
    return fromProfile(r && r.gender);
  } catch (_) {
    return "u";
  }
}

/** Who words like "heels" or "men's kurta" are for: "m", "f" or "u". */
function ofText(text) {
  const t = String(text || "").replace(NOT_ABOUT_PEOPLE, " ");
  // Said outright ("for women", "men's"): that settles it; both, or
  // neither, settles nothing.
  const forWomen = FOR_WOMEN.test(t);
  const forMen = FOR_MEN.test(t);
  if (forWomen !== forMen) return forWomen ? "f" : "m";
  if (forWomen && forMen) return "u";
  const f = FEMALE.test(t);
  const m = MALE.test(t);
  if (f && !m) return "f";
  if (m && !f) return "m";
  return "u";
}

/** May an item tagged [item] be shown to a user whose gender is [user]? */
function fits(user, item) {
  if (item === "u") return true;
  return user === item;
}

/** Kinds of things that come in men's and women's versions. */
const GENDERED_TOPICS = new Set(["fashion", "beauty", "sports"]);

/**
 * An interest as the user should see it: who it is for, and the words
 * searched at the stores. "running shoes" for a man → "running shoes for
 * men" (tag "m"); "air fryer" stays "air fryer" (tag "u").
 */
function forUser(detail, topic, user) {
  const words = String(detail || "").trim();
  const said = ofText(words);
  if (said !== "u") return { g: said, words };
  if (user !== "u" && GENDERED_TOPICS.has(topic) && words) {
    return { g: user, words: `${words.toLowerCase()} for ${user === "m" ? "men" : "women"}` };
  }
  return { g: "u", words };
}

module.exports = { fromProfile, ofUser, ofText, fits, forUser, GENDERED_TOPICS };
