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

/** Words that make an item women's. */
const FEMALE = new RegExp(
  "\\b(" + [
    "women'?s?", "woman'?s?", "ladies", "lady", "girls?", "female", "her", "womens",
    "dress(?:es)?", "gowns?", "sarees?", "saris?", "kurtis?", "lehengas?", "salwars?", "dupattas?",
    "anarkalis?", "blouses?", "skirts?", "leggings", "nighties?", "maternity", "lingerie", "bras?",
    "heels?", "stilettos?", "wedges", "ballerinas?", "handbags?", "purses?", "clutch(?:es)?",
    "tote bags?", "makeup", "make up", "lipsticks?", "mascara", "eyeliner", "kajal", "eyeshadows?",
    "blush", "nail polish", "earrings?", "jhumkas?", "bangles?", "anklets?", "mangalsutras?",
    "necklaces?", "hair straighteners?", "epilators?",
  ].join("|") + ")\\b", "i");

/** Words that make an item men's. */
const MALE = new RegExp(
  "\\b(" + [
    "men'?s?", "man'?s?", "mens", "gents?", "boys?", "male", "his",
    "beard", "trimmers?", "shav(?:er|ers|ing)", "aftershave", "kurtas?", "sherwanis?", "dhotis?",
    "lungis?", "neckties?", "ties", "cufflinks?", "boxers?", "briefs", "blazers? for men",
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

/** Who words like "heels" or "beard trimmer" are for: "m", "f" or "u". */
function ofText(text) {
  const t = String(text || "");
  // An explicit "for women" / "for men" settles it first.
  if (/\bwom[ae]n'?s?\b|\bladies\b|\bgirls?\b/i.test(t)) return "f";
  if (/\bm[ae]n'?s?\b|\bgents?\b|\bboys?\b/i.test(t)) return "m";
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
