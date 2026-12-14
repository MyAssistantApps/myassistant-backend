/**
 * THE WALLET — THE RULES (see store.js for the pots and the ledger).
 *
 * MODE (CREDITS in the server's .env, or the admin panel's switch, which wins):
 *   off      nothing is counted, nothing is shown in the app. The default.
 *   observe  every paid action is counted and shown; nothing is ever refused.
 *            Use this first: it shows what real people would spend.
 *   enforce  an action that the wallet cannot cover is refused with words
 *            the app can show, or moved to the cheaper voice.
 *
 * PRICES are in credits; one credit costs us about ₹0.0285 (docs: backend
 * issue #66). PLANS grant credits for 30 days; a plan is bought as a
 * 30-day pass, not an auto-renewing mandate. PACKS never lapse. All three
 * tables can be replaced from the admin panel (billing_settings: "prices",
 * "plans", "packs") without a deploy.
 *
 * WHAT A TURN COSTS is worked out on the server from the words that were
 * said (about 900 characters a minute, the figure the speech meter uses):
 * the phone sends no durations, and a number the phone could set is not a
 * number to bill by.
 *
 * BUYING: a Razorpay Payment Link from OUR account for OUR sale (a plan or
 * a pack) — the one case where money to our account is right. The credits
 * are added when Razorpay's signed webhook says the link was paid, for the
 * exact amount, once. Not offered to a Google Play build (Play requires its
 * own billing): the app does not show Buy there.
 */
const store = require("./store");

const DEFAULTS = {
  prices: {
    typed_turn: 20,          // one typed question and its answer
    standard_minute: 65,     // standard voice, per minute of speech
    live_minute: 320,        // live voice, per minute of speech
    web_search: 50,
    image: 500,
    call_minute: 250,        // an AI phone call placed for the user
  },
  plans: [
    // 50 a day (owner, 2026-12-02): at 100 a free account could cost about
    // Rs 85 a month. New accounts also get welcome credits (growth.js).
    { id: "free", name: "Free", pricePaise: 0, credits: 0, freeDaily: 50, liveVoice: false,
      blurb: "50 credits a day. Standard voice." },
    { id: "plus", name: "Plus", pricePaise: 19900, credits: 1500, freeDaily: 100, liveVoice: true,
      blurb: "1,500 credits a month, live voice." },
    { id: "pro", name: "Pro", pricePaise: 49900, credits: 5000, freeDaily: 100, liveVoice: true,
      blurb: "5,000 credits a month, live voice." },
    { id: "professional", name: "Professional", pricePaise: 149900, credits: 15000, freeDaily: 100, liveVoice: true,
      blurb: "15,000 credits a month for a clinic or office, with reminder calls." },
  ],
  packs: [
    { id: "pack_1000", credits: 1000, pricePaise: 9900 },
    { id: "pack_5000", credits: 5000, pricePaise: 44900 },
    { id: "pack_10000", credits: 10000, pricePaise: 79900 },
  ],
};

async function table(name) {
  const v = (await store.settings()).get(name);
  if (name === "prices") return { ...DEFAULTS.prices, ...(v && typeof v === "object" ? v : {}) };
  return Array.isArray(v) && v.length ? v : DEFAULTS[name];
}

const MODES = new Set(["off", "observe", "enforce"]);
async function mode() {
  const set = (await store.settings()).get("mode");
  if (MODES.has(set)) return set;
  const env = String(process.env.CREDITS || "off").trim().toLowerCase();
  return MODES.has(env) ? env : "off";
}

async function planOf(id) {
  const plans = await table("plans");
  return plans.find((p) => p.id === id) || plans.find((p) => p.id === "free") || DEFAULTS.plans[0];
}

/** Minutes of speech in these words: 900 characters a minute, a quarter-minute at least. */
function minutesOf(...texts) {
  const chars = texts.reduce((n, t) => n + String(t || "").length, 0);
  if (!chars) return 0;
  return Math.max(0.25, Math.round((chars / 900) * 100) / 100);
}

/** What one finished turn costs. */
async function turnCost({ engine, mode: turnMode, user, reply }) {
  const p = await table("prices");
  if (engine === "live" || turnMode === "live") {
    const m = minutesOf(user, reply);
    return { credits: Math.ceil(m * p.live_minute), what: `Live voice, ${m} min`, minutes: m, kind: "live" };
  }
  if (turnMode === "voice") {
    const m = minutesOf(user, reply);
    return { credits: Math.ceil(m * p.standard_minute), what: `Standard voice, ${m} min`, minutes: m, kind: "standard" };
  }
  return { credits: p.typed_turn, what: "Typed reply", minutes: 0, kind: "typed" };
}

/**
 * Charges a finished action. Never throws and never blocks the action that
 * already happened: in `enforce`, what could not be covered is simply not
 * taken, and the NEXT action is the one refused (allowed()).
 */
async function charge(userId, credits, what) {
  try {
    const m = await mode();
    if (m === "off" || !userId || !(credits > 0)) return null;
    await require("./growth").welcome(userId).catch(() => {});
    const w = await store.get(userId);
    const plan = await planOf(w.plan);
    return await store.spend(userId, credits, { what, freeDaily: plan.freeDaily });
  } catch (e) {
    console.warn("wallet: charge failed:", e.message);
    return null;
  }
}

async function chargeTurn(userId, turn) {
  const c = await turnCost(turn);
  return charge(userId, c.credits, c.what);
}

async function chargeAction(userId, action, units = 1) {
  const p = await table("prices");
  const each = p[action];
  if (!each) return null;
  const label = { web_search: "Web search", image: "Picture", call_minute: "AI phone call" }[action] || action;
  return charge(userId, Math.ceil(each * units), units === 1 ? label : `${label}, ${units} min`);
}

async function balance(userId) {
  const w = await store.get(userId);
  const plan = await planOf(w.plan);
  const free = Math.max(0, plan.freeDaily - Number(w.free_used));
  return { plan, w, free, monthly: Number(w.monthly_left), pack: Number(w.pack_left),
    total: free + Number(w.monthly_left) + Number(w.pack_left) };
}

/**
 * May this person start [action] now? Only `enforce` ever says no.
 * action: "live" (a live voice session), "turn", "image", "call", "search".
 */
async function allowed(userId, action) {
  const m = await mode();
  if (m !== "enforce" || !userId) return { ok: true };
  const b = await balance(userId);
  const p = await table("prices");
  if (action === "live") {
    if (!b.plan.liveVoice) {
      return { ok: false, code: "plan", message: "Live voice is part of the paid plans. Standard voice is used instead." };
    }
    if (b.total < p.live_minute / 4) {
      return { ok: false, code: "credits", message: "You are out of credits for live voice. Standard voice is used instead; add credits in Wallet." };
    }
    return { ok: true };
  }
  const need = { turn: 1, search: p.web_search, image: p.image, call: p.call_minute }[action] ?? 1;
  if (b.total < need) {
    return { ok: false, code: "credits",
      message: "You have used your credits for today. Add credits in Wallet, or continue tomorrow." };
  }
  return { ok: true };
}

/* ---------------- what the phone shows ---------------- */
async function summary(userId) {
  const m = await mode();
  if (m === "off") return { enabled: false };
  const growth = require("./growth");
  // Welcome credits arrive the first time the wallet is opened or charged.
  const welcomed = await growth.welcome(userId).catch((e) => { console.warn("wallet: welcome failed:", e.message); return false; });
  const streak = await growth.daily(userId).catch((e) => { console.warn("wallet: daily gift failed:", e.message); return null; });
  const b = await balance(userId);
  const [prices, plans, packs, rows] = await Promise.all([table("prices"), table("plans"), table("packs"), store.ledger(userId, 30)]);
  const extra = await growth.status(userId, { wallet: b.w, total: b.total, streak })
    .catch((e) => { console.warn("wallet: growth status failed:", e.message); return {}; });
  // Rupees a credit is worth at the smallest pack's price, for "worth Rs 50"
  // (bigger packs are discounted, so their rate would undersell a gift).
  const smallest = packs.length ? packs.reduce((a, x) => (x.credits < a.credits ? x : a)) : null;
  const cheapest = smallest ? smallest.pricePaise / Math.max(1, smallest.credits) : 0;
  return {
    ...extra,
    welcomed: Boolean(welcomed),
    paisePerCredit: Math.round(cheapest * 100) / 100,
    enabled: true,
    enforced: m === "enforce",
    canBuy: canSell(),
    // The Play build buys through Google Play Billing (billing/play.js).
    playBilling: require("./play").configured(),
    plan: { id: b.plan.id, name: b.plan.name, liveVoice: Boolean(b.plan.liveVoice), periodEnd: Number(b.w.period_end) },
    credits: { free: b.free, freeDaily: b.plan.freeDaily, monthly: b.monthly, pack: b.pack, total: b.total },
    prices,
    plans: plans.map((p) => ({ id: p.id, name: p.name, pricePaise: p.pricePaise, credits: p.credits,
      freeDaily: p.freeDaily, liveVoice: Boolean(p.liveVoice), blurb: p.blurb || "" })),
    packs,
    activity: rows.map((r) => ({ id: Number(r.id), at: Number(r.at), kind: r.kind, credits: Number(r.credits), what: r.what })),
    // Payments in rupees (2026-12-14): what was paid, when, and how it went.
    orders: await ordersFor(userId, 10).catch(() => []),
  };
}

/** The user's payments, in words the Wallet shows. */
async function ordersFor(userId, limit = 20) {
  const rows = await store.ordersOf(userId, limit);
  const out = [];
  for (const o of rows) out.push(await orderView(o));
  return out;
}
async function orderView(o) {
  const item = await skuOf(o.sku).catch(() => null);
  return {
    id: Number(o.id), name: item ? item.name : String(o.sku), amountPaise: Number(o.amount_paise),
    refundedPaise: Number(o.refunded_paise) || 0,
    status: String(o.status), via: o.provider === "play" ? "Google Play" : "Razorpay",
    at: Number(o.created_at), paidAt: Number(o.paid_at) || 0,
  };
}
/** One of the user's payments (the app asks while the payment page is open). */
async function orderStatus(userId, id) {
  const o = await store.orderOf(userId, id);
  return o ? orderView(o) : null;
}

/** Where the payment page sends the user when they have paid (routes: /wallet-return). */
function returnUrl(orderId) {
  // Not PUBLIC_BASE_URL: production's still names the old address.
  const base = String(process.env.WALLET_RETURN_BASE || "https://api.myassistantapp.tech").replace(/\/+$/, "");
  return `${base}/wallet-return?order=${Number(orderId)}`;
}

/* ---------------- buying ---------------- */
function rzp() {
  return { keyId: process.env.RAZORPAY_KEY_ID || "", keySecret: process.env.RAZORPAY_KEY_SECRET || "" };
}
function canSell() {
  const c = rzp();
  return Boolean(c.keyId && c.keySecret && process.env.RAZORPAY_WEBHOOK_SECRET);
}

class BuyError extends Error {
  constructor(code, message, status = 409) { super(message); this.code = code; this.status = status; }
}

async function skuOf(sku) {
  const plans = await table("plans");
  const packs = await table("packs");
  const plan = plans.find((p) => p.id === sku && p.pricePaise > 0);
  if (plan) return { kind: "plan", id: plan.id, name: `${plan.name} plan, 30 days`, pricePaise: plan.pricePaise, credits: plan.credits };
  const pack = packs.find((p) => p.id === sku);
  if (pack) return { kind: "pack", id: pack.id, name: `${pack.credits.toLocaleString("en-IN")} credits`, pricePaise: pack.pricePaise, credits: pack.credits };
  return null;
}

/** Starts a recharge: an order of ours and Razorpay's page to pay it on. */
async function buy(userId, sku, { fetchImpl = fetch } = {}) {
  if ((await mode()) === "off") throw new BuyError("off", "The wallet is not available yet.", 404);
  if (!canSell()) throw new BuyError("unavailable", "Recharges are not available yet. Please try again later.");
  const item = await skuOf(String(sku || ""));
  if (!item) throw new BuyError("sku", "That plan or pack does not exist.");
  const order = await store.createOrder({ userId, sku: item.id, amountPaise: item.pricePaise });
  const c = rzp();
  // Razorpay emails its receipt when it knows the address (2026-12-14).
  const who = await require("../db").one("SELECT name, email FROM users WHERE id = $1", [Number(userId)]).catch(() => null);
  const email = who && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(who.email || "")) ? String(who.email) : "";
  try {
    const res = await fetchImpl("https://api.razorpay.com/v1/payment_links", {
      method: "POST",
      headers: { "content-type": "application/json",
        authorization: "Basic " + Buffer.from(`${c.keyId}:${c.keySecret}`).toString("base64") },
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        amount: item.pricePaise, currency: "INR", accept_partial: false,
        description: `MyAssistant: ${item.name}`.slice(0, 200),
        reference_id: `wallet-${order.id}`,
        expire_by: Math.floor(Date.now() / 1000) + 30 * 60,
        ...(email ? { customer: { email, ...(who.name ? { name: String(who.name).slice(0, 60) } : {}) } } : {}),
        notify: { sms: false, email: Boolean(email) }, reminder_enable: false,
        callback_url: returnUrl(order.id), callback_method: "get",
        notes: { purpose: "wallet", order_id: String(order.id), sku: item.id },
      }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.id || !j.short_url) throw new Error(`gateway ${res.status}`);
    const saved = await store.attachOrder(order.id, { providerId: j.id, url: j.short_url });
    return { orderId: Number(saved.id), url: saved.url, amountPaise: item.pricePaise, name: item.name };
  } catch (e) {
    await store.failOrder(order.id).catch(() => {});
    console.error("wallet: could not start a recharge:", e.message);
    throw new BuyError("gateway", "The payment page could not be opened. Please try again.", 502);
  }
}

/**
 * Razorpay says a payment link was paid (payments/routes.js has already
 * checked the signature). Ours when its id is one of our orders; the
 * credits are added once, and only for the full amount.
 */
async function onWebhook(event) {
  if (!event) return null;
  // Closed unpaid: the order stops counting as open (2026-12-14).
  if (event.event === "payment_link.expired" || event.event === "payment_link.cancelled") {
    const link = event.payload?.payment_link?.entity;
    if (!link || !link.id || !(await store.orderByProvider(link.id))) return null;
    const closed = await store.expireOrder(link.id);
    return { order: closed ? Number(closed.id) : null, expired: Boolean(closed) };
  }
  if (event.event === "refund.processed" || event.event === "refund.created") return onRefund(event);
  if (event.event !== "payment_link.paid") return null;
  const link = event.payload?.payment_link?.entity;
  const pay = event.payload?.payment?.entity;
  if (!link || !link.id) return null;
  const order = await store.orderByProvider(link.id);
  if (!order) return null; // not a wallet order: the professionals' flow handles it
  const paid = Number(link.amount_paid ?? pay?.amount ?? 0);
  if (paid < Number(order.amount_paise) || String(link.currency || "INR") !== "INR") {
    console.error(`wallet: order ${order.id} paid ${paid}, expected ${order.amount_paise}: not credited`);
    require("../feedback/store").alert(`Wallet order ${order.id} was paid a different amount`, { details: `paid ${paid} paise, expected ${order.amount_paise}` }).catch(() => {});
    return { order: Number(order.id), credited: false };
  }
  const claimed = await store.claimPaid(link.id, pay?.id || "");
  if (!claimed) return { order: Number(order.id), credited: false, repeat: true };
  const item = await skuOf(claimed.sku);
  if (!item) return { order: Number(order.id), credited: false };
  const ref = `order-${claimed.id}`;
  if (item.kind === "plan") await store.setPlan(claimed.user_id, item.id, item.credits, { what: item.name, ref });
  else await store.addPack(claimed.user_id, item.credits, { what: item.name, ref });
  notify(claimed.user_id, "Credits Added", `${item.name} is active. ${item.credits.toLocaleString("en-IN")} credits were added to your wallet.`);
  return { order: Number(claimed.id), credited: true, userId: Number(claimed.user_id) };
}

/**
 * A refund from the Razorpay dashboard (2026-12-14): the credits it paid
 * for are taken back once, in proportion to the amount refunded.
 */
async function onRefund(event) {
  const r = event.payload?.refund?.entity;
  if (!r || !r.payment_id || !r.id) return null;
  const order = await store.orderByPayment(r.payment_id);
  if (!order) return null; // not a wallet payment
  if (event.event === "refund.created" && r.status !== "processed") return { order: Number(order.id), pending: true };
  const item = await skuOf(order.sku);
  if (!item) return { order: Number(order.id), reversed: 0 };
  const amount = Number(order.amount_paise) || 1;
  const refunded = Math.min(amount, Number(r.amount) || 0);
  const credits = Math.round(item.credits * (refunded / amount));
  const done = await store.reverseOrder(order, {
    credits, kind: item.kind, paise: refunded, ref: `refund-${r.id}`,
    what: `Refund: ${item.name}`,
  });
  if (done === null) return { order: Number(order.id), repeat: true };
  const { taken, full } = done;
  notify(order.user_id, "Refund Processed",
    `Your payment for ${item.name} was refunded. ${taken.toLocaleString("en-IN")} credits were removed from your wallet.`);
  return { order: Number(order.id), reversed: taken, full };
}

function notify(userId, title, body) {
  require("../db").one("SELECT fcm_token FROM users WHERE id = $1", [Number(userId)])
    .then((u) => (u && u.fcm_token
      ? require("../services/push").sendNotification(u.fcm_token, title, body, { type: "wallet" }) : null))
    .catch(() => {});
}

/** The owner gives credits or a plan by hand (a pilot customer, an apology). */
async function grant(userId, { plan, credits, days, note }) {
  if (plan) {
    const p = await planOf(plan);
    if (p.id !== plan) throw new BuyError("sku", "No such plan.");
    await store.setPlan(userId, p.id, credits != null ? Number(credits) : p.credits, { days: Number(days) || 30, what: note || `${p.name} plan (granted)` });
  } else if (Number(credits) > 0) {
    await store.addPack(userId, Number(credits), { what: note || "Credits granted" });
  } else throw new BuyError("sku", "Give a plan or a number of credits.");
  return balance(userId);
}

module.exports = {
  DEFAULTS, mode, table, minutesOf, turnCost, charge, chargeTurn, chargeAction, allowed, balance,
  summary, buy, onWebhook, grant, canSell, notify, BuyError, MODES, skuOf,
  ordersFor, orderStatus, returnUrl,
};
