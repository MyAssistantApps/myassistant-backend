/**
 * RIDE PROVIDERS — the seam between "book a cab" and a company that can
 * actually send one (owner, 2026-11-21).
 *
 * Every provider has the same shape:
 *
 *   id, label
 *   available()                     true when its credentials are set
 *   estimate({ pickup, drop })      → { fare, currency, etaMin, product }
 *   book({ pickup, drop, rider, productId, userId })
 *                                   → { externalId, status, fare, ... }
 *   status(externalId, { userId })  → { status, driver, vehicle, otp, etaMin }
 *   cancel(externalId, { userId })  → true
 *
 * pickup / drop = { name, address, lat, lng } (lat/lng may be null).
 * status is one of: searching | accepted | arriving | in_progress |
 * completed | cancelled | no_drivers.
 *
 * WHICH ARE LIVE
 * - test: a simulated provider for building and demonstrating the whole
 *   flow. It never contacts a real company and every word it produces
 *   says "test booking". On only when RIDES_TEST_PROVIDER=on, never by
 *   default, so production cannot book a pretend cab by accident.
 * - uber: Uber's Ride Requests API (estimates, POST /v1.2/requests,
 *   status, cancel). Partner-gated: needs Uber's approval for the
 *   privileged "request" scope, then each rider links their Uber account
 *   (OAuth). Credentials: UBER_CLIENT_ID, UBER_CLIENT_SECRET,
 *   UBER_REDIRECT_URI; per-user tokens in ride_accounts.
 * - ola: Ola's partner booking API (XAPP token from affiliates@olacabs.com
 *   plus the rider's Ola authorisation). Credentials: OLA_XAPP_TOKEN.
 *
 * Until a real provider is approved, book_ride falls back to the
 * documented deep link (the provider's own confirm screen), which works
 * today without any agreement. See docs/RIDES.md for what to send each
 * company.
 */
const crypto = require("crypto");

const R = 6371; // km
// Number(null) is 0: a missing coordinate is not the Gulf of Guinea.
const real = (v) => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v));
function km(a, b) {
  if (![a?.lat, a?.lng, b?.lat, b?.lng].every(real)) return null;
  const rad = (d) => (Number(d) * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/* ------------------------------------------------------------------ *
 * TEST PROVIDER — the whole lifecycle, nothing real.
 * ------------------------------------------------------------------ */
const testRides = new Map(); // externalId -> { createdAt, cancelled, otp, ... }
const TEST_STEP_MS = Number(process.env.RIDES_TEST_STEP_MS) || 20_000;

const test = {
  id: "test",
  label: "Test Cabs",
  test: true,
  available: () => process.env.RIDES_TEST_PROVIDER === "on",
  async estimate({ pickup, drop }) {
    const d = km(pickup, drop) ?? 7; // no coordinates: a typical city hop
    return { fare: Math.round(60 + d * 18), currency: "INR", etaMin: 4, product: "Test Mini", distanceKm: Math.round(d * 10) / 10 };
  },
  async book({ pickup, drop }) {
    const e = await test.estimate({ pickup, drop });
    const externalId = `test_${crypto.randomBytes(6).toString("hex")}`;
    testRides.set(externalId, {
      createdAt: Date.now(),
      cancelled: false,
      otp: String(crypto.randomInt(1000, 10000)),
      driver: { name: "Test Driver", phone: "", rating: 4.8 },
      vehicle: { model: "Test Hatchback", plate: "KA 00 TE 0000", colour: "White" },
    });
    return { externalId, status: "searching", fare: e.fare, currency: e.currency, etaMin: e.etaMin, product: e.product };
  },
  async status(externalId) {
    const r = testRides.get(externalId);
    if (!r) return { status: "cancelled" };
    if (r.cancelled) return { status: "cancelled" };
    // One step per check at most, once its time has come, so every status
    // is seen in order however the checks are spaced.
    r.step = r.step || 0;
    if (Date.now() - r.createdAt >= (r.step + 1) * TEST_STEP_MS) r.step++;
    const step = r.step;
    const status = ["searching", "accepted", "arriving", "in_progress", "completed"][Math.min(step, 4)];
    const out = { status, etaMin: Math.max(0, 4 - step) };
    if (status !== "searching") Object.assign(out, { driver: r.driver, vehicle: r.vehicle, otp: r.otp });
    return out;
  },
  async cancel(externalId) {
    const r = testRides.get(externalId);
    if (r) r.cancelled = true;
    return true;
  },
};

/* Uber and Ola booking on the user's own account was removed with
 * Linked Accounts (2026-12-18): a ride request opens their app instead. */

const ALL = { test };

/** The providers that can book right now, real ones first. */
function live() {
  return [test].filter((p) => {
    try { return p.available(); } catch { return false; }
  });
}

module.exports = { ALL, live, km, _testRides: testRides };
