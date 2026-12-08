# Launch readiness (audit of 2026-12-03)

Four independent reviews of the code were run on 2026-12-03 before the
Google Play launch: backend security, data flow and privacy, performance
at launch scale, and product and revenue. The work landed on branch
`owner/launch-ready` in both repositories (backend and app).

## Result in one paragraph
No critical security flaw and no way for one user to reach another user's
data was found. The real risks were **money** (AI spend that the limits did
not see, cheap accounts able to use up the daily AI budget), **policy**
(contacts uploaded without the disclosure Google Play requires; a privacy
policy that did not match the code) and **one live fault** (every picture
failed because OpenAI retired the image model). All were fixed and tested.

## What was fixed

| Area | Problem | Fix |
|---|---|---|
| Spend | Live voice sessions were metered at $0, so the daily limits never saw them. | Opening a session counts a small reservation (`REALTIME_SESSION_USD`, default 0.02; it was 0.10 until 2026-12-08, which used up a user's 3-dollar cap after about 28 app opens) and each spoken turn is metered when the phone records it (`voice_turn`, from OpenAI's token counts); per-user (`REALTIME_DAILY_SESSIONS_USER`, 150) and whole-server (`REALTIME_DAILY_SESSIONS_GLOBAL`, 1500) daily session caps. `src/ops/budget.js`, `src/ops/spend.js` |
| Spend | Fresh e-mail accounts could together use up the global AI budget. | `SPEND_DAILY_USD_UNVERIFIED` (0.50) until the phone is verified. |
| Abuse | Verification calls could be requested in bulk. | Per-network daily limit on `/phone/call-code`; 2 per hour and 4 per day per account. |
| Leaks | Provider error text could reach the phone from `/ai/generate`. | Only plain sentences are returned (`safeMessage` in `src/ai/routes.js`). |
| Load | Many large `/ai/generate` bodies in parallel could exhaust memory. | At most 4 in flight per user. |
| Privacy | The address book was uploaded with no disclosure. | `lib/services/contacts_consent.dart`: a disclosure sheet before the Android prompt; nothing is uploaded until the user agrees; earlier users are asked once. |
| Privacy | "Help improve the assistant" (team review of conversations) was on by default. | Default is now `ask` (off until the user turns it on), `src/users/helpImprove.js`. |
| Policy | Privacy policy and terms did not match the code. | Rewritten (`src/routes/legal.js`): contact upload, calls and call notes, every processor, Google API Limited Use, 18+, Grievance Officer, Data Protection Board, backups, affiliate links. |
| Logs | Some logs held names, message text, full phone numbers. | Ids and lengths only. |
| Speed | Chat screens scanned the whole `agent_messages` table on every poll. | Index on `(from_user_id, to_phone_number, id DESC)`. |
| Bug | Chats over 500 messages stopped showing new ones. | Newest 500 are shown. |
| Speed | Reminder calls waited behind research, video and indexing jobs. | Claimed first (`src/infra/jobs.js`). |
| Stability | Deploys cut answers short; some caches never shrank. | 18 s graceful shutdown; `BoundedMap` caches; write chains forgotten once settled. |
| Pictures | `gpt-image-1.5` no longer exists on the account; all pictures failed on live. | `gpt-image-2`, with automatic fallback when a configured model is retired (`src/services/ai/openai.js`). |
| Play | Battery-exemption permission (likely rejection); Play build needed two separate switches. | Removed from the Play build; `tool/build_play.sh`; Gradle refuses `store=play` without `--dart-define=STORE=play`. |
| Pricing | App and server showed different plans and pack prices. | One list: plan id `professional`; packs Rs 99 / 449 / 799. |
| Insight | Only two analytics events. | `funnel_<step>` events for every onboarding step and the plans screen (`lib/services/funnel.dart`). |
| Revenue | A Play build could not take payment. | Google Play Billing (below). |

## Confirmed sound (no change needed)
- Every SQL query is parameterised; dynamic column names come from allowlists.
- Per-user isolation on reminders, documents, chats, groups, calls, outcomes.
- Server-side fetches are protected against internal addresses, including DNS rebinding (`src/services/safeFetch.js`).
- Sign-in: pinned JWT algorithm, account lock after failures, constant timing, "sign out everywhere".
- Webhooks are signed or secret-protected; wallet credits cannot be applied twice.
- Risky actions need the owner's confirmation after untrusted content (`src/ai/approval.js`).
- No secrets in the public repositories (all history scanned).
- Account export and deletion cover every personal table (`src/routes/privacy.js`).

## Google Play readiness

| Item | State |
|---|---|
| Self-updater | Compiled out of the Play build; install permissions removed; checked by CI (`tool/check_play_build.sh`). |
| SMS, call log, usage stats, accessibility, notification reader | Removed from the Play build (`android/app/src/playRelease/AndroidManifest.xml`). |
| Contacts | Prominent disclosure and consent before upload. |
| Battery-optimisation exemption | Removed from the Play build. |
| Foreground services (microphone, floating bubble) | Need the Play Console declaration with a short video. |
| Full-screen intent, exact alarms | Needed for wake-up reminders; declare as an alarm use case. |
| Display over other apps | Turned on by the user in Settings; explained in the app. |
| Data safety form | Declare: contacts (optional), audio, approximate location, photos, files, email and calendar (optional), app activity, crash logs. |
| Gmail read access | Restricted scope: needs Google OAuth verification and a security assessment, or remove it from the Play build. |
| Build | `tool/build_play.sh <build-number>` only. |

### Google Play Billing
Plans are 30-day passes, so every product is a **one-time, consumable** in-app
product. Create these in the Play Console with exactly these ids and prices:

| Product id | Price (incl. GST) | Gives |
|---|---|---|
| `plus` | Rs 199 | Plus plan, 30 days, 1,500 credits |
| `pro` | Rs 499 | Pro plan, 30 days, 5,000 credits |
| `professional` | Rs 1,499 | Professional plan, 30 days, 15,000 credits |
| `pack_1000` | Rs 99 | 1,000 credits |
| `pack_5000` | Rs 449 | 5,000 credits |
| `pack_10000` | Rs 799 | 10,000 credits |

Then create a Google Cloud service account, grant it "View financial data"
and "Manage orders" in the Play Console, and put its JSON key in the server's
`GOOGLE_PLAY_SERVICE_ACCOUNT`. Flow: the app buys through Play
(`lib/features/wallet/play_billing.dart`), the server checks the token with
Google, credits it once and consumes it (`POST /wallet/play`,
`src/billing/play.js`). Razorpay stays for the website and the
direct-download build.

## Production settings to review before a public launch
- `ALLOW_DEV_PHONE_VERIFY=false`.
- `CREDITS=observe` for a week, then `enforce`.
- `SPEND_DAILY_USD_GLOBAL`: raise in step with revenue (today's default 40 holds roughly 3,000 to 7,000 daily users).
- `HELP_IMPROVE_DEFAULT` unset (defaults to `ask`).
- An OpenAI project budget as the last safety net.
- `npm run test:production` prints warnings for unsafe settings.

## History
- 2026-12-03: audits run and fixes made on `owner/launch-ready`; public website added (`src/site`).
