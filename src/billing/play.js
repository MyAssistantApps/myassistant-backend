/**
 * GOOGLE PLAY BILLING (2026-12-03). On the Play build, plans and credit
 * packs are digital goods and must be bought through Google Play (Payments
 * policy); Razorpay stays for the website and the direct-download build.
 *
 * Every plan here is a 30-day pass, never an auto-renewing mandate, so all
 * six products are ONE-TIME, consumable in-app products in the Play Console
 * with the server's own ids: plus, pro, professional, pack_1000, pack_5000,
 * pack_10000. The price the console charges must match the server's table.
 *
 *   POST /wallet/play { productId, purchaseToken }
 *
 * The phone sends what Play gave it; the credits come only from what
 * GOOGLE says about that token (Play Developer API, purchases.products.get):
 * bought, not cancelled, for this app, and made by THIS account (the app
 * passes the user id as obfuscatedAccountId). A token is credited once
 * (unique (provider, provider_id) on wallet_orders) and then consumed, so
 * the same pack can be bought again.
 *
 * Env:
 *   GOOGLE_PLAY_SERVICE_ACCOUNT  the service account's JSON key (raw JSON or
 *                                base64), with "View financial data" and
 *                                "Manage orders" in the Play Console.
 *   GOOGLE_PLAY_PACKAGE          default com.myassistant.myassistant
 * Without the key the route answers 503 and the app says purchases are not
 * available yet.
 */
const crypto = require("crypto");

const API = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications";
const SCOPE = "https://www.googleapis.com/auth/androidpublisher";

class PlayError extends Error {
  constructor(message, status = 409, code = "play") { super(message); this.status = status; this.code = code; }
}

function packageName() {
  return process.env.GOOGLE_PLAY_PACKAGE || "com.myassistant.myassistant";
}

function serviceAccount() {
  const raw = String(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT || "").trim();
  if (!raw) return null;
  try {
    const text = raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
    const j = JSON.parse(text);
    return j.client_email && j.private_key ? j : null;
  } catch (_) {
    return null;
  }
}

const configured = () => Boolean(serviceAccount());

let token = { value: "", until: 0 };
/** An OAuth access token for the service account (JWT bearer grant). */
async function accessToken({ fetchImpl = fetch, now = Date.now() } = {}) {
  if (token.value && now < token.until - 60_000) return token.value;
  const sa = serviceAccount();
  if (!sa) throw new PlayError("Purchases through Google Play are not available yet.", 503, "unavailable");
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const iat = Math.floor(now / 1000);
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({
    iss: sa.client_email, scope: SCOPE, aud: sa.token_uri || "https://oauth2.googleapis.com/token", iat, exp: iat + 3600,
  })}`;
  const sig = crypto.sign("RSA-SHA256", Buffer.from(unsigned), sa.private_key).toString("base64url");
  const r = await fetchImpl(sa.token_uri || "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${sig}` }).toString(),
    signal: AbortSignal.timeout(10_000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new PlayError("Google Play could not be reached. Please try again.", 502, "google");
  token = { value: j.access_token, until: now + (Number(j.expires_in) || 3600) * 1000 };
  return token.value;
}

const enc = encodeURIComponent;

/** What Google says about one purchase token. */
async function purchase(productId, purchaseToken, { fetchImpl = fetch } = {}) {
  const at = await accessToken({ fetchImpl });
  const r = await fetchImpl(`${API}/${enc(packageName())}/purchases/products/${enc(productId)}/tokens/${enc(purchaseToken)}`, {
    headers: { authorization: `Bearer ${at}` }, signal: AbortSignal.timeout(10_000),
  });
  if (r.status === 404 || r.status === 400) throw new PlayError("Google Play does not recognise this purchase.", 409, "unknown");
  if (!r.ok) throw new PlayError("Google Play could not confirm the purchase. Please try again.", 502, "google");
  return r.json();
}

async function consume(productId, purchaseToken, { fetchImpl = fetch } = {}) {
  const at = await accessToken({ fetchImpl });
  const r = await fetchImpl(`${API}/${enc(packageName())}/purchases/products/${enc(productId)}/tokens/${enc(purchaseToken)}:consume`, {
    method: "POST", headers: { authorization: `Bearer ${at}` }, signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) console.warn(`wallet: play consume ${productId} answered ${r.status}`);
  return r.ok;
}

/**
 * Checks a purchase with Google and adds what it bought, once.
 * Returns { credited, repeat, item }.
 */
async function redeem(userId, { productId, purchaseToken } = {}, { fetchImpl = fetch } = {}) {
  const service = require("./service");
  const store = require("./store");
  const uid = Number(userId);
  const sku = String(productId || "").trim();
  const tok = String(purchaseToken || "").trim();
  if (!sku || !tok || tok.length > 4096) throw new PlayError("The purchase details are incomplete.", 400, "input");
  if ((await service.mode()) === "off") throw new PlayError("The wallet is not available yet.", 404, "off");
  const item = await service.skuOf(sku);
  if (!item) throw new PlayError("That plan or pack does not exist.", 400, "sku");

  const p = await purchase(sku, tok, { fetchImpl });
  // 0 = purchased, 1 = cancelled, 2 = pending (cash, UPI collect not done yet).
  if (Number(p.purchaseState) === 2) throw new PlayError("The payment is still pending. Your credits appear once Google Play confirms it.", 202, "pending");
  if (Number(p.purchaseState) !== 0) throw new PlayError("This purchase was cancelled.", 409, "cancelled");
  if (p.obfuscatedExternalAccountId && String(p.obfuscatedExternalAccountId) !== String(uid)) {
    console.error(`wallet: play token for account ${p.obfuscatedExternalAccountId} sent by user ${uid}`);
    throw new PlayError("This purchase belongs to another account.", 409, "account");
  }

  const order = await store.claimPlayOrder({ userId: uid, sku: item.id, amountPaise: item.pricePaise, token: tok, orderId: p.orderId || "" });
  if (!order) {
    const prior = await store.orderByToken("play", tok);
    if (prior && Number(prior.user_id) !== uid) throw new PlayError("This purchase belongs to another account.", 409, "account");
    await consume(sku, tok, { fetchImpl }).catch(() => {});
    return { credited: false, repeat: true, item };
  }
  const ref = `order-${order.id}`;
  try {
    if (item.kind === "plan") {
      await store.setPlan(uid, item.id, item.credits, { what: item.name, ref });
      await require("./service").clearManualOnPurchase(uid);
    }
    else await store.addPack(uid, item.credits, { what: item.name, ref });
  } catch (e) {
    // Not credited: forget the claim so the phone's retry can credit it.
    await store.unclaimOrder(order.id).catch(() => {});
    throw e;
  }
  await consume(sku, tok, { fetchImpl }).catch(() => {});
  console.log(`wallet: play ${item.id} credited to user ${uid} (order ${order.id})`);
  return { credited: true, repeat: false, item };
}

module.exports = { configured, redeem, PlayError, packageName, _reset() { token = { value: "", until: 0 }; } };
