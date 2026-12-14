# MyAssistant docs: start here

The decisions, research and plans behind MyAssistant, kept in the repository
so that any person or AI session can pick up the work without the chat it
came from. Read this page first, then the document for your task.

| Document | What it answers |
|---|---|
| [LAUNCH_READINESS.md](LAUNCH_READINESS.md) | What the December 2026 audits checked, what was fixed, what Google Play still needs, and the open items before a public launch. |
| [SCALING_PLAN.md](SCALING_PLAN.md) | How many users the system holds today (measured), what breaks first under a sudden rush, and the staged plan to 10 lakh users. |
| [GROWTH_STRATEGY.md](GROWTH_STRATEGY.md) | Market, positioning, pricing, unit economics, the 90-day launch plan and the revenue streams to prioritise. |
| [INFRA_AND_AI_COST.md](INFRA_AND_AI_COST.md) | Caching today (no Redis), how to cut AI cost, why to stay on PostgreSQL, and the move to AWS. |
| [AFFILIATE_PROGRAMS.md](AFFILIATE_PROGRAMS.md) | Amazon Associates India and Cuelinks: rules, commission, cashback, payouts, and the setup steps. |
| [OWNER_ACTIONS.md](OWNER_ACTIONS.md) | Everything only the owner can do: sign-ups, keys, store and compliance steps. |
| [RIDES.md](RIDES.md) | Cabs, food, groceries and parcels: providers and how they plug in. |

## The next things to do (keep this list current)

**Owner (needs the company's identity, accounts or money):**
1. Release `owner/launch-ready` (both repos) to production.
2. Google Play Console: create the six one-time products and a service account for purchase checks ([LAUNCH_READINESS.md](LAUNCH_READINESS.md#google-play-billing)).
3. Name a Grievance Officer and give the registered company address (privacy policy, DPDP Act).
4. Production settings before a public launch: `ALLOW_DEV_PHONE_VERIFY=false`; set an OpenAI project budget.
5. WhatsApp verification codes: set up the WhatsApp Business account and template ([OWNER_ACTIONS.md](OWNER_ACTIONS.md#whatsapp-verification-codes)).
   Then the SMS backup: DLT registration and MSG91 ([OWNER_ACTIONS.md](OWNER_ACTIONS.md#sms-verification-codes-backup-for-numbers-not-on-whatsapp)).
6. Choose the website domain; complete the Amazon Associates and Cuelinks sign-ups ([AFFILIATE_PROGRAMS.md](AFFILIATE_PROGRAMS.md)).
7. Gmail read access: start Google's OAuth verification, or remove Gmail reading from the Play build.
8. Approve hosting spend for Stage 2 of [SCALING_PLAN.md](SCALING_PLAN.md).
9. Recharges (2026-12-14): create a Razorpay account (KYC); put `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` and `RAZORPAY_WEBHOOK_SECRET` in the server's `.env`; add the webhook in the Razorpay dashboard (address and events in `deploy/docker-vps/production.flags`); then switch the admin panel's Wallet page to observe. Razorpay's review will look at `/legal/pricing`, `/legal/refunds` and `/contact` (all live).
10. Keep OpenAI topped up with auto-recharge: when it runs out, Gemini answers, but live voice falls back to the standard voice.
11. DNS: `backend.envisionsit.in` still points at the old server (189.72.146.77), which stopped answering on 2026-12-14. Builds before 269 use that address. Point it at 200.97.184.110 (the new server already answers for it).

**Engineering, in order:**
1. ~~Phone verification without voice calls~~ *(done 2026-12-03: codes by WhatsApp; needs the owner's WhatsApp setup, see OWNER_ACTIONS.md)*. SMS backup through MSG91 built 2026-12-04 (needs DLT registration, see OWNER_ACTIONS.md).
2. ~~A capacity gate: a waitlist with invites when the system is full~~ *(done 2026-12-12: `src/users/capacity.js`, `test:capacity`. Off until `SIGNUP_CAP_DAILY` is set on the server; waitlist and invites at `/admin-panel/api/waitlist`)*.
3. ~~Morning briefs and date reminders selected in SQL, not user by user~~ *(done 2026-12-12, `test:scheduler-sql`)*; ~~reminder calls on their own timer~~ *(done 2026-12-12: an urgent lane in `src/infra/jobs.js`, `test:urgent-lane`; `JOB_URGENT_LANE=off` turns it off)*.
4. Shared state out of process memory (voice sessions, call results, rate limits) so more than one server can run.
5. Files in object storage (Cloudflare R2 or S3) and off-server backups.
6. ~~Paywall at the moment of need; low-credit and trial-ending notifications~~ *(done 2026-12-12: `src/billing/notices.js`, `test:notices`; in the app every 402 offers Add Credits and the notices open Wallet)*.
7. ~~Win-back notification after 3 and 7 quiet days~~ *(done 2026-12-12, same file; `WINBACK=off` turns it off)*. Play in-app review prompt after a success is still to do (needs the `in_app_review` package).
8. ~~Sign-in screen in the user's language~~ *(done 2026-12-12: the app's `lib/screens/auth/auth_strings.dart`, six languages)*.
9. ~~Gemini stands in when OpenAI cannot answer~~ *(done 2026-12-14: `src/services/ai/gemini.js`, `test:ai-standby`)*.
10. ~~Wallet end to end~~ *(done 2026-12-14: return from the payment page, payment status, payments list, expiry, refunds, receipts; `test:wallet`)*. ~~Forgot password~~ *(done 2026-12-14: a code to the verified phone, `test:password-reset`)*. ~~Notification settings~~ *(done 2026-12-14, `test:notify-prefs`)*. ~~Change your own name in Settings~~ *(done 2026-12-14)*.

## House rules for these docs
- The repository is **public**. Never write keys, passwords, personal data,
  or step-by-step ways to abuse the service here.
- Date every decision (YYYY-MM-DD) and say who made it.
- When something is done, move it from "next" to the document's history,
  rather than deleting it.
