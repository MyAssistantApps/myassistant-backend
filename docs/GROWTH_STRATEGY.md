# Growth and revenue strategy

Written 2026-12-03 from a review of the code and of the Indian market.
Figures marked *estimate* are derived from the code's own cost table and
should be checked against a week of real spend (admin panel, spend page).

## Market (as researched 2026-12-03)
- Consumer AI chat is effectively free in India:
  - ChatGPT Go launched at Rs 399/month and was then made free for 12 months from November 2025.
  - Jio users got Google AI Pro free for 18 months.
  - Airtel gave Perplexity Pro free to its customers.
  - Sarvam's Indus offers voice-first chat in 22 Indian languages (beta since February 2026).
- Gemini and Alexa hold the default-assistant slot on phones and speakers.
- About Rs 399/month is the reference price for consumer AI; operator bundles anchor users at Rs 0.
- Play Store: localise the listing in every supported language; custom store listings can target
  language, region or campaign.

## Positioning
Do not sell "AI chat". Sell what the free assistants do not do:
- **For everyone:** "The assistant that does it for you, in your language."
  - Calls placed for you.
  - Reminders that ring you.
  - Messages by voice.
  - A morning brief.
  - Best prices, in English, Hindi, Kannada, Tamil, Telugu and Malayalam.
- **For practices:** "A front desk for your clinic, chambers or shop."
  - Appointments and follow-up calls.
  - Dues and invoices.
  - A public page found on Google.

## What exists in the code (2026-12-03)

| Stream | State |
|---|---|
| Credits wallet and plans (`src/billing`) | Built. Free: 50 credits a day. Plans: Plus Rs 199, Pro Rs 499, Professional Rs 1,499 (30-day passes). Packs: Rs 99 / 449 / 799. Welcome credits, referrals, a 14-day Professional trial, streaks. Off on production until `CREDITS` is set. |
| Google Play Billing | Built (see LAUNCH_READINESS.md). Needs the Play Console products and service account. |
| Razorpay | Built for the website and the direct-download build; keys not on production. |
| Affiliate links (`src/affiliate`) | About 40 merchants. Amazon through Associates; Flipkart, Myntra, Ajio, Nykaa and others through Cuelinks. Swiggy, Zomato, Blinkit, Zepto, Uber, Ola, Rapido and Urban Company links earn nothing yet. |
| Cashback (`src/cashback`) | Built. `CASHBACK_SHARE_PCT` defaults to 100 (users get the whole commission); set it to 50. Off until `CASHBACK=on`. |
| Professional workspaces and public pages | Free features. |
| Astrology engine (`src/jyotish`) | Built; not monetised. |

## Unit economics (*estimates*)
- A credit costs us about Rs 0.0285.
  - A typed turn is about Rs 0.57.
  - A standard-voice minute is Rs 1.85.
  - A live-voice minute is Rs 9.1.
  - An image is Rs 14.
  - An AI phone-call minute is Rs 7.1.
- **Free user:** about Rs 15 to 25 a month in AI when active.
- **Consumer revenue:** with 2 to 3% paying, about Rs 4 to 6 per monthly user, plus Rs 2 to 5 from affiliates.
  That is **below the cost of free users**, so cap free use from day one.
- **Plus Rs 199:**
  - Nets about Rs 143 after GST and Play's 15% fee.
  - Typical AI cost is about Rs 51, so about Rs 90 margin.
  - Live voice is the expensive part, so keep standard voice as the default.
- **Professional Rs 1,499:**
  - Nets about Rs 1,080 through Play, or Rs 1,245 through the website.
  - Typical cost is Rs 150 to 300.
  - One subscriber covers about 50 free users.

## Revenue priorities
1. **Professional plan for practices.** Highest value per user; sold in person to doctors, advocates and shops, with a
   14-day trial, the public page and the Monday report as proof.
2. **Consumer plans and small packs through Play Billing.** Rs 99 packs suit the Indian top-up habit.
3. **Affiliate commission.** Amazon earns commission only; Cuelinks stores can carry cashback, shared at 50%.

## Pricing (incl. GST)

| Tier | Monthly | Yearly (planned) | Notes |
|---|---|---|---|
| Free | Rs 0 | | 30 to 50 credits a day; standard voice; reminders and the morning brief do not use credits |
| Plus | Rs 199 | Rs 1,799 | Standard voice by default; live voice metered |
| Pro | Rs 499 | Rs 4,999 | |
| Professional | Rs 1,499 | Rs 14,999 | Per practice; 14-day trial |
| Packs | Rs 99 / 449 / 799 | | Never expire |

Yearly plans are shown on the Premium screen but the server sells only
30-day passes today.

## The first 90 days
- **Days 0 to 30:**
  - Release; wallet in `observe` for a week, then `enforce`; Play Billing live.
  - Play listing in six languages, with Hindi and Kannada custom listings.
  - Launch in one state (Karnataka) first.
  - Watch the funnel events daily.
- **Days 31 to 60:**
  - Sign up 50 to 100 doctors and advocates in person.
  - Invite-a-friend through WhatsApp.
  - Turn on Cuelinks and cashback at a 50% share.
  - Ask for a Play review after a successful task.
- **Days 61 to 90:**
  - Test yearly versus monthly and small packs.
  - Paid astrology reports.
  - Raise the AI budget as revenue grows.

**Targets (suggested, not benchmarked):**
- Day-1 retention 35% or better; day-30 retention 12% or better.
- Free to paid 2.5% or better.
- 100 paying practices by day 90.
- 70% of sign-ups complete a first task.

## Product changes ranked by revenue and retention impact
1. Play Billing. *(Done 2026-12-03.)*
2. Wallet on (`observe`, then `enforce`).
3. Close typed phone verification (`ALLOW_DEV_PHONE_VERIFY=false`) so welcome and referral credits cannot be farmed.
4. One server-driven price list in the app. *(Ids and pack prices aligned 2026-12-03; the Premium screen still uses
   its own copy.)*
5. Funnel and paywall analytics. *(Funnel done 2026-12-03.)*
6. Paywall at the moment of need, with low-credit and trial-ending notifications (`src/billing/growth.js` has
   `lowAt`).
7. Professional conversion: trial-to-paid messages in the Monday report; web checkout for practices; a call to action
   for practices on the website.
8. Live-voice cost control: standard voice by default on Plus; live minutes metered and visible.
9. Affiliate economics: `CASHBACK_SHARE_PCT=50`, `CUELINKS_CID`, `CASHBACK=on`; pursue the untracked partner
   merchants.
10. Sign-in in the user's language; win-back notification after 3 and 7 quiet days; Play in-app review prompt.

## History
- 2026-12-03: strategy written; Play Billing, funnel events and price alignment shipped on `owner/launch-ready`.
