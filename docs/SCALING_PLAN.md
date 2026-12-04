# Scaling plan: from today to 10 lakh users

Written 2026-12-03 after the owner asked whether the system would survive
10 lakh (1 million) users arriving suddenly. **Short answer: not as it runs
today.** The code's foundations are sound; the hosting and a few
single-server assumptions are the limits.

## Measured capacity today
Production runs on one VPS: 1 vCPU, 3.8 GB RAM + 4 GB swap, shared with the
development stack and other applications. A throwaway copy of the server and
database on the same machine was load-tested with `loadtest/run.js`
(autocannon, 40 connections, 12 s per scenario, low priority):

| Scenario | Requests/s | p50 | p99 |
|---|---|---|---|
| `/health` | 1,551 | 18 ms | 101 ms |
| App config | 718 | 48 ms | 186 ms |
| Signed-in check | 542 | 63 ms | 218 ms |
| **Realistic launch/home mix** | **304** | 102 ms | 500 ms |

No AI is included. At about one request per active user every 10 seconds,
the ceiling is roughly **3,000 users active at the same moment**.

## What breaks first under a sudden rush (in order)
1. **Sign-up.** Phone verification by voice call has a whole-server daily cap
   (`CALL_CODE_DAILY_LIMIT`, 300) and costs money per call. Most new users
   would be stuck at the phone step.
2. **AI switches off.** The global daily AI budget (`SPEND_DAILY_USD_GLOBAL`,
   default 40) is a deliberate brake; it is used up after a few thousand users.
3. **The server saturates** past about 3,000 active users; requests time out
   for everyone, including the other applications on the machine.
4. **The database** is on the same machine, pool of 20 connections, no pooler.
5. **OpenAI rate limits** for the organisation cap AI turns per minute. A
   server-side turn is roughly 10,000 tokens (about 30k characters of prompt
   plus up to 40 tool schemas).
6. **Morning briefs and date reminders** are built user by user inside one
   10-minute tick (`src/proactive/scheduler.js`).
7. **State in process memory** (voice sessions `src/ai/sessions.js`, Bolna call
   map `src/agents/agentCall.js`, rate-limit counters) prevents simply adding
   servers.
8. **Files and backups** are on the same disk (`./data`, `backups/`).
9. **Cost.** 10 lakh daily users on free AI: roughly Rs 1.5 to 2.5 crore a
   month (estimate from the credit cost table in `src/billing/service.js`).
   Without the wallet enforced this is pure loss.

## What is already right
- Stateless JWT sign-in.
- The job queue uses `FOR UPDATE SKIP LOCKED` (safe across servers).
- The scheduler runs under a leader lock (one runner across servers).
- Parameterised SQL, indexes on the hot paths, spend circuit-breaker.

## The plan

### Stage 1: before launch (code)
- Phone verification by SMS OTP or carrier check first; voice call only as fallback.
- **Capacity gate**: when the system is full, new sign-ups join a waitlist and
  get an invite later, instead of everyone failing.
- Wallet `enforce` from day one (free use capped).
- Scheduler sweeps selected in SQL (local hour window, anti-join on "already
  sent"); batched FCM sends; reminder calls on their own timer.
- Voice-session turn state and the Bolna call map in Postgres; rate limits in a shared store.
- Uploaded files in object storage (Cloudflare R2 or S3); off-server backups.

### Stage 2: up to about 1 lakh daily users (hosting, owner approval)
Estimated Rs 15,000 to 40,000 a month.
- Production on its own servers, away from other applications.
- 2 to 4 API servers behind a load balancer; a separate worker for jobs and the scheduler.
- Managed Postgres with PgBouncer; Redis for shared state.
- Website and static files behind a CDN (Cloudflare).
- Higher OpenAI usage tier.

### Stage 3: 10 lakh and beyond
- Auto-scaling containers.
- Postgres read replica; partition the largest tables (messages, turns, spend).
- A second AI provider (for example Azure OpenAI) for headroom and failover.
- Load tests against the real setup before each growth push.

## Launch recommendation
Launch in one state first, with the capacity gate and the wallet on, and
widen as each stage is proven. A controlled rush reads as demand; an
uncontrolled one reads as a broken app in Play Store reviews.

## History
- 2026-12-03: capacity measured; plan written.
