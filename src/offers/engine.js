/**
 * WHICH OFFERS TO SHOW — matched on our server, never sent out.
 *
 * Without consent: partner stores only, the same for everyone (nothing
 * about the person is used). With consent ("Personalised Offers" on):
 *   - a birthday or anniversary in the next 7 days → a gift store, with
 *     the reason shown ("Ravi's birthday is in 3 days");
 *   - the interests in "What We Know" → stores of that kind.
 * Every offer carries label "Partner Offer" and opens through /go/<store>,
 * so the store and network see only an anonymous click id.
 *
 * NEVER PERSONALISED: medicines and insurance (health and regulated
 * financial products), whatever the profile says.
 */
const merchants = require("../affiliate/merchants");
const store = require("./store");

const LABEL = "Partner Offer";
const NEVER_PERSONAL = new Set(["Medicines", "Insurance"]);
const GIFT_STORES = ["fnp", "igp"];
/** People who belong to a practice, not to the user's own life. */
const PRACTICE_KINDS = ["patient", "client", "customer", "student", "lead"];

function card(m, { key, title, body, reason = "", personal = false, cashback = false }) {
  return {
    key, label: LABEL, personal, title, body, reason,
    merchant: { id: m.id, name: m.name, color: m.color || "", category: m.category },
    cashback,
  };
}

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

/** Stores of these categories, earning ones first, cashback ones before those. */
function storesIn(categories, cb) {
  const cats = new Set(categories);
  return merchants.MERCHANTS
    .filter((m) => cats.has(m.category) && !NEVER_PERSONAL.has(m.category))
    .map((m) => ({ m, earns: merchants.trackedUrl(m).tracked, cb: cb.has(m.id) }))
    .sort((a, b) => (b.cb - a.cb) || (b.earns - a.earns))
    .map((x) => x.m);
}

/**
 * The offers for one person, best first, at most [limit].
 * { personal: bool, offers: [...] }
 */
async function forUser(userId, { tzOffsetMin = 330, now = Date.now(), limit = 8 } = {}) {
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
        key: `date:${d.name}:${d.label}`, personal: true, cashback: cb.has(m.id),
        title: `A Gift for ${d.name}`,
        body: `Flowers, cakes and gifts from ${m.name}, delivered on the day.`,
        reason: `${d.name}'s ${d.label} is ${when(d.days)}.`,
      }));
    }
    for (const i of await store.interests(uid)) {
      const topic = store.TOPICS[i.topic];
      if (!topic) continue;
      const m = storesIn(topic.categories, cb).find((s) => !seen.has(`interest:${i.topic}:${s.id}`));
      if (!m) continue;
      push(card(m, {
        key: `interest:${i.topic}:${m.id}`, personal: true, cashback: cb.has(m.id),
        title: i.detail ? `${i.detail} at ${m.name}` : `${topic.name} at ${m.name}`,
        body: cb.has(m.id) ? `Shop at ${m.name} from the app and earn cashback.` : `Browse ${m.name} from the app.`,
        reason: `You told us you are interested in ${i.detail || topic.name.toLowerCase()}.`,
      }));
    }
  }

  // The same for everyone: stores that earn, cashback first.
  const general = merchants.MERCHANTS
    .filter((m) => !NEVER_PERSONAL.has(m.category) && merchants.trackedUrl(m).tracked)
    .sort((a, b) => cb.has(b.id) - cb.has(a.id));
  for (const m of general) {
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

module.exports = { forUser, dailyOffer, daysUntil, upcomingDates, LABEL, NEVER_PERSONAL };
