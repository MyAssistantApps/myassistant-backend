# Infrastructure, caching, AI cost and the move to AWS

Written 2026-12-03 for three questions from the owner:
1. Do we have Redis or other caching?
2. How do we cut AI cost?
3. How hard is the move to AWS, and which database should we use?

## 1. Caching today

| What | Where | Notes |
|---|---|---|
| Redis | **None** | Nothing in the code or the compose files uses Redis. |
| Web search results | Postgres table `search_cache` (`src/tools/searchCache.js`) | Repeat searches are answered from the database. |
| Weather, place names | In-process maps (`BoundedMap`, 5,000 entries) | Lost on restart; per server. |
| Spend totals for the budget brake | In-process, 30 s | `src/ops/budget.js` |
| Rate-limit counters | In-process (express-rate-limit) | Counted per server, not shared between servers. |
| Voice sessions, Bolna call map | In-process | Must move before running more than one server. |
| OpenAI prompt cache | Automatic on OpenAI's side | Cached tokens are recorded in `ai_spend.tokens_cached`, but the request is not shaped to get the most from it (see below). |

**Do we need Redis now?** No. On one server, Postgres and process memory
are enough, and Redis would compete for the one vCPU. **Add Redis
(ElastiCache on AWS) when there is more than one API server**, for:
- voice-session state;
- shared rate limits;
- the Bolna call map;
- short-lived caches.

## 2. Cutting AI cost (in order of value)

1. **Get the prompt cache to hit.** *(Done 2026-12-03; see below.)*
   - How it works:
     - OpenAI bills repeated prefixes (1,024 tokens and more) at a large discount and answers them faster.
     - Our system prompt already puts the fixed rules first and the user's details after them (`src/agents/runtime.js`).
     - What breaks the cache: the **tool list changes from turn to turn**. Up to 40 tools are picked per turn by
       relevance (`src/tools/relevance.js`), and the tools sit at the very start of the request.
   - Fixes:
     - Send a fixed core set of tools first, always in the same order, and add the turn-specific ones after it.
     - Pass `prompt_cache_key` with the user id, so one user's turns land on the same cache.
     - Measure the hit rate from `ai_spend.tokens_cached` before and after.
2. **Shorter prompts.**
   - The voice prompt is about 30,000 characters (roughly 8,000 tokens), plus up to 40 tool schemas.
   - Trim rules that repeat, and send fewer tool schemas (about 15).
   - Every token removed is saved on every turn.
3. **Batch API for background work.**
   - Summaries, memory extraction, embeddings, the weekly report and quote cards need no instant answer.
   - The Batch API costs about half.
4. **Right model for the job.**
   - Replies already use `gpt-5.4-nano`. Keep the stronger models for the Manager, deep research and drafting.
   - Never use a large model for classification or extraction.
5. **Answer without AI when possible.**
   - Time, date, weather, set-a-reminder and call-a-contact can be handled by rules before the model.
   - Common questions (prices, news, weather by city) can be cached by shape, as `search_cache` already does for
     searches.
6. **Live voice is the most expensive feature** (about Rs 9 a minute against Rs 1.85 for standard voice).
   - Keep standard voice as the default on the free and Plus tiers.
   - Cap realtime context (`truncation`) so long sessions do not grow in cost.
   - Meter minutes, not just sessions.
7. **Embeddings.**
   - Today they are stored as JSON in Postgres and scored in Node (`src/docs/intelligence.js`, `src/memory`).
   - Move them to **pgvector**: the database does the search, the server's CPU is freed, and it scales.
8. **Wallet on (`CREDITS=enforce`).** Free use is capped, so cost follows revenue.

## 3. Database: stay on PostgreSQL

**Do not move to MongoDB.** The reasons:
- **The data is relational.** Users, wallets and a ledger, orders, appointments, cases, invoices, and messages
  between users.
- **Money and jobs need transactions and row locks.** The wallet, `FOR UPDATE SKIP LOCKED` in the job queue and
  the leader lock all depend on them.
- **A switch would mean a rewrite.** More than 40 tables and hand-written SQL throughout the code.
- **Everything else is covered by Postgres extensions:**
  - JSONB covers flexible documents;
  - pgvector covers AI search;
  - partitioning covers very large tables.

**On AWS:**
- Start with **Amazon RDS for PostgreSQL**, in the Mumbai region (`ap-south-1`), for latency and Indian data rules.
  Use automated backups and Multi-AZ.
- Move to **Aurora PostgreSQL** later, if read replicas and storage growth demand it.
- Put RDS Proxy or PgBouncer in front once there are several API servers.

## 4. Moving to AWS

The backend already runs in Docker (`deploy/docker-vps/compose.yml`), so the move is mostly infrastructure, not a
rewrite.

### Option A: lift and shift (1 to 2 days)
1. One EC2 instance in Mumbai running the same Docker Compose stack, or the app on EC2 with the database on RDS.
2. Copy the database with `pg_dump` and `pg_restore`, and copy the `data/` folder.
3. Point the DNS to the new server. Downtime is a few minutes during the final database copy.
- Cost: about $60 to $120 a month.

### Option B: built to scale (2 to 3 weeks, including the Stage 1 code changes in SCALING_PLAN.md)

| Piece | AWS service |
|---|---|
| API servers, worker | ECS Fargate (or EC2 Auto Scaling), with images in ECR |
| Database | RDS PostgreSQL (later Aurora), with RDS Proxy |
| Shared state | ElastiCache Redis |
| Files (documents, recordings, APKs) | S3 |
| HTTPS and load balancing | Application Load Balancer and ACM certificates (replaces Caddy) |
| Website and static files | CloudFront in front of S3 |
| Secrets (`.env`) | Secrets Manager or Parameter Store |
| Logs, metrics, alarms | CloudWatch (Prometheus metrics already exist at `/metrics`) |

- Cost at launch scale: about $250 to $600 a month, growing with users.
- Apply for **AWS Activate** startup credits before moving.

### Code changes the move needs
- Voice sessions, the Bolna call map and rate limits moved to Redis or Postgres (process memory today).
- Uploaded files written to S3 instead of the local `data/` folder.
- The scheduler and job worker as a separate service (the same code, started with a flag).
- Health checks already exist (`/health`, `/health/ready`).

## Prompt caching: done (2026-12-03)
- What changed:
  - The per-turn part of the system prompt (`TURN_MARK` in `src/services/ai/openai.js`) now goes next to the newest
    user message.
  - Tools keep one order: CORE first, then the rest by name.
  - Each request carries an anonymous per-user `prompt_cache_key`.
- Measured on dev with the real voice prompt and real tools, on a user's second turn: **cached input went from 18%
  to 95%** of the prompt (1,664 to 8,832 of about 9,300 tokens).
- With cached input billed at a fraction of the normal price, this cuts the input cost of follow-up turns by roughly
  three quarters, and replies start sooner.
- Tests: `npm run test:prompt-cache`.
- Live voice is unchanged: it is one realtime session, which OpenAI caches on its own.

## 5. Making the code base better
- **Split the very large files.**
  - `src/tools/builtins.js` is about 9,600 lines; split it into one file per tool family (calls, reminders,
    shopping, documents and so on).
  - `src/routes/admin_web.js` is about 1,900 lines.
- **One test runner.** About 57 test scripts each print their own results. Moving to Node's built-in `node:test`
  gives one report, parallel runs and coverage.
- **Type checking.** Add JSDoc types with `tsc --checkJs` on the most important modules (billing, budget, privacy),
  without rewriting into TypeScript.
- **Observability.** Use a request id on every log line, structured JSON logs and a few dashboards (latency, errors,
  AI spend, cache hit rate).
- **Feature flags in one place.** Many `ENV` switches are spread across files; one module listing them all, with
  their defaults, makes production review easier.

## History
- 2026-12-03: written after a code review of caching, AI usage and hosting.
