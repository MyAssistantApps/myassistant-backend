/**
 * THINGS THAT STOP A FEATURE QUIETLY, REPORTED TO THE DEVELOPER'S INBOX.
 *
 * 2026-10-01: the Bolna wallet was at $6 and nobody knew; Gemini's image
 * model was out of quota and Style Studio told the client "your photo was
 * unclear". Each of those now lands in developer_feedback as an ops alert
 * (feedback/store.alert, from "server", once per window), so the inbox the
 * developer opens every session shows the money and quota problems before
 * the client finds them.
 */
const DAY = 24 * 3600 * 1000;
const BALANCE_EVERY_MS = 6 * 3600 * 1000;

let lastBalanceCheck = 0;

/** Bolna's wallet, read off the account; alert when it is below the floor. */
async function checkBolnaBalance({ now = Date.now(), fetchImpl = fetch } = {}) {
  const key = process.env.BOLNA_API_KEY;
  if (!key) return null;
  const floor = Number(process.env.BOLNA_LOW_BALANCE_USD || 10);
  let j;
  try {
    const r = await fetchImpl("https://api.bolna.ai/user/me", {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) return null;
    j = await r.json();
  } catch (_) {
    return null;
  }
  const wallet = Number(j?.wallet);
  if (!Number.isFinite(wallet)) return null;
  if (wallet < floor) {
    // One summary for the day whatever the exact figure (alert() dedupes on it).
    await require("../feedback/store").alert(
      `Calling balance is low on Bolna (under $${floor}) — top up or the assistant's calls stop`,
      { details: `wallet $${wallet.toFixed(2)}; concurrency ${JSON.stringify(j?.concurrency || {})}`, windowMs: DAY },
    ).catch(() => {});
    return { wallet, low: true };
  }
  return { wallet, low: false };
}

/** Called by the picture modules when the image model answers 429: once a day is enough. */
async function imageQuota(note) {
  await require("../feedback/store").alert(
    "Pictures are off: the image model is out of quota (429) — top up or raise the limit on the OpenAI key",
    { details: String(note || "").slice(0, 300), windowMs: DAY },
  ).catch(() => {});
}

/** Run from the proactive sweep; the balance is read at most every six hours. */
/**
 * THE WALLET HAS WATCHED LONG ENOUGH (2026-12-08). It is released in
 * "observe": credits are counted and nobody is refused, so the plans, the
 * free allowance and the free pool can be checked against real use before
 * they bind. That is a seven-day job. Nobody remembers a date in a release
 * note, so the server keeps it: the first day it sees observe is written to
 * billing_settings, and from WALLET_OBSERVE_DAYS (7) days later the admin
 * inbox carries a reminder, once a day until the mode changes. Leaving
 * observe (to enforce or off) forgets the date.
 */
async function checkWalletObserve({ now = Date.now() } = {}) {
  let mode;
  const store = require("../billing/store");
  try { mode = await require("../billing/service").mode(); } catch (_) { return null; }
  const key = "observe_since";
  const since = Number((await store.settings(true)).get(key)) || 0;
  if (mode !== "observe") {
    if (since) await store.setSetting(key, 0);
    return null;
  }
  if (!since) {
    await store.setSetting(key, now);
    return { since: now, due: false };
  }
  const days = Number(process.env.WALLET_OBSERVE_DAYS) > 0 ? Number(process.env.WALLET_OBSERVE_DAYS) : 7;
  if (now - since < days * DAY) return { since, due: false };
  const on = new Date(since + 5.5 * 3600_000).toISOString().slice(0, 10);
  await require("../feedback/store").alert(
    `The wallet has been in observe mode for ${Math.floor((now - since) / DAY)} days: review it and switch to enforce`,
    { details: `In observe since ${on}. Open the admin panel's Wallet page (credits beside real AI cost, the free pool, who would ` +
        "have been refused); if the numbers hold, set CREDITS=enforce in the server's .env and restart the backend.", windowMs: DAY },
  ).catch(() => {});
  return { since, due: true };
}

async function sweep({ now = Date.now() } = {}) {
  if (now - lastBalanceCheck < BALANCE_EVERY_MS) return 0;
  lastBalanceCheck = now;
  await checkWalletObserve({ now }).catch((e) => console.warn("alerts: wallet observe check failed:", e.message));
  const b = await checkBolnaBalance({ now });
  return b && b.low ? 1 : 0;
}

module.exports = { checkBolnaBalance, checkWalletObserve, imageQuota, sweep, _reset() { lastBalanceCheck = 0; } };
