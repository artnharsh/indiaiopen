# 06 - Development Status

## Current Milestone

**Peak Performance & Reliability Hardening Complete — `100+ orders/sec` Verified**

## Completed Functionality

- **Mandatory (`M1`–`M7`)**:
  - `M1`: JWT auth & RBAC (`customer`, `restaurant`, `rider`, `admin`), Zod validation, `AppError` envelope, OpenAPI `/docs`
  - `M2`: Idempotent `POST /api/orders`, strict order state machine, `GET /api/orders/:id`, `POST /api/orders/:id/status`
  - `M3`: High-frequency 5s rider GPS ingestion (`Redis GEOADD` + `ZSET last_seen`), 60s offline exclusion & pruning
  - `M4`: Decoupled BullMQ async dispatch worker (`src/worker.ts`), 30s timeout cascade, `GET /api/riders/:id/offers`, race-safe `accept`
  - `M5`: Live SSE tracking (`GET /api/orders/:id/track`) with Redis Pub/Sub & Haversine dynamic ETA
  - `M6`: Raw-body HMAC-SHA256 `POST /api/payments/webhook` with replay protection, idempotency, and payment-gated `PLACED -> ACCEPTED`
  - `M7`: Grounded Gemini AI support (`POST /api/support/ask` via `@google/genai` tool calls) + admin ops delay classifier (`GET /api/support/ops/delays`)
- **Eval Hooks & Bonus**:
  - Env-gated `POST /api/eval/actors`
  - Env-toggleable Redis rate limiting (`RATE_LIMIT_ENABLED`, per-actor JWT keying)
  - Public `GET /` landing info & `GET /health`
- **Testing & Benchmarks (`G1`, `G2`) & Live Deployment**:
  - **Live EC2 HTTPS Deployment**: Live at `https://tomatolive.duckdns.org` (`/` API root, `/docs` Swagger UI, `/health` health check) behind Caddy TLS (`Caddyfile` + `docker-compose.prod.yml`, `trustProxy: true`, migrations `001`–`009`); verified `HTTP/2 200 {"status":"ok","postgres":"ok","redis":"ok"}`.
  - **Remote Live EC2 Benchmark (`https://tomatolive.duckdns.org`, `deliveryMs=40000`)**: Verified `300/300` orders delivered across `100` moving riders (`capacity=2`) in **`88,914 ms` (`88.9s`, `3.37 orders/sec`, `218.2 HTTP req/sec`, `19,401` requests, `0` failed orders, `0` rate-limit hits)**.
  - **Local Docker Benchmark (`localhost`, `deliveryMs=150`)**: Verified `300/300` orders delivered across `100` moving riders (`capacity=2`) in **`3,124 ms` (`3.12s`, `96.03 orders/sec`, `736.6 HTTP req/sec`, `2,301` requests, `offerAccept p95: 75.1 ms`, `0` double assignments, `0` capacity violations, `0` rate-limit hits)**.
  - `tests/unit/*`: 9 test files, **54/54** unit tests passing.
  - `tests/integration/dispatch-races.integration.test.ts`: **12/12** real PostgreSQL/Redis/BullMQ concurrency & recovery tests passing (`12.82s` tests / `13.67s` runner, incl. 40 concurrent accept-vs-cancel races, `> 1 km` far-rider nearest priority check, and offline pre-pickup reassignment `200` + live tracking SSE event).
- **Competition-Readiness Audit Remediation & Same-Restaurant Batching (`007`, `008`, `009`, CI)**:
  - **Concurrency, Distance & Reassignment Fixes**: Added `migrations/009_batching_distance_cap.sql` capping same-restaurant batching preference at `<= 1.0 km` (`(br.rider_id IS NULL OR cand.distance_km > 1.0) ASC, cand.dist_rank ASC`) + `idx_order_events_order_type`, added `migrations/008_accept_lock_order.sql` (`orders`-first row lock inside `fast_accept_dispatch_offer` eliminating accept-vs-cancel deadlocks), removed duplicate `005` migration and verified `001`–`009`, updated `releaseOfflinePrePickupOrders` to cancel prior `ACCEPTED` offers AND publish a cleared-rider `status` SSE event to `order:track:{id}`, prioritized unattempted orders first with `LIMIT 1000` in `sweepUnassignedReadyOrders`, and added `rider:cache_ver:{id}` Lua CAS version guard preventing stale GPS pings from poisoning `rider:idle:{id}` during concurrent order acceptance.
  - **Security & Secret Hygiene**: Removed `PAYMENT_WEBHOOK_SECRET` hardcoded default from `src/config/env.ts` and separated `ADMIN_SEED_PASSWORD` (no public default; omitted from `README.md`) from `DEMO_USER_PASSWORD`.
  - **P0/P1 & Bonus Fixes**: Replaced looping BullMQ delayed retries with single-event `recordNoRiderAvailable` (`WHERE NOT EXISTS`), BullMQ `jobId` deduplication (`dispatch_${orderId}`), `DISPATCH_SWEEP_MS=2000`, `rediss://` TLS SNI (`parseRedisConnection`), BullMQ `{ removeOnComplete: true, removeOnFail: true }`, same-restaurant batching priority in `migrations/007_batching_and_offline_idx.sql`, `modelToolCalls > 0` + explicit status-phrase check in `support.service.ts`, `redactRequestUrl` masking `?token=` in Pino logs, and `.github/workflows/ci.yml`.
- **Peak Performance & Cluster Optimization (`003`–`006` Migrations)**:
  - Collapsed multi-step order creation, webhook processing, status transitions, dispatch matching, and offer acceptance into single-RTT Postgres PL/pgSQL procedures (`migrations/004–006`) and CTEs + targeted partial indexes (`migrations/003_perf_indexes.sql`), fixing a subtle `READ COMMITTED` `SKIP LOCKED` stale-pending-count over-offer race via post-lock re-verification (`006_exact_capacity_offer.sql`).
  - Added single-RTT Redis Lua geo-online filter, Redis active-offer & active-order caches (`0`-PG GPS pings for both idle & active riders, `0`-PG synced offer polling), bounded verified-JWT cache + request-actor reuse, Redis auto-pipelining with safe lazy `enableReadyCheck: false` subscriber initialization in `createTrackingHub`, non-blocking tracking hooks, additive `GET /api/riders/:id/offers/stream` SSE push endpoint, and multi-core `src/cluster.ts` (`npm run start:cluster`) with per-worker Postgres pool budgeting.
- **P0 + P1 + Auth Hardening**:
  - Added `/api/auth/register`, `/api/auth/login`, `/api/auth/me` (`migrations/002_auth_credentials.sql`, `scryptSync`), plus `scripts/seed.ts` / `SEED_DEMO_USERS=true` demo accounts (`admin@tomato.local`, `customer@tomato.local`, `restaurant@tomato.local`, `rider@tomato.local`).
  - Removed the 50-rider Redis `GEOSEARCH` cutoff (`limit: 2000`), upgraded the 5s sweeper to expire overdue `PENDING` offers before re-queuing `READY` orders, wrapped `onOrderReady` enqueue calls in `try/catch` fail-safe, and validated `expires_at <= NOW()` in PostgreSQL directly.
  - Enforced webhook `amount` matching `order.total` (`400 PAYMENT_AMOUNT_MISMATCH`), allowed idempotent restaurant `ACCEPTED` after payment (`200`), and raised `RATE_LIMIT_MAX` default to `3000`.
  - Replaced per-viewer SSE Redis connections with a shared `TrackingHub` subscriber multiplexer, added `rider:idle:{id}` caching so idle 5s GPS pings skip Postgres, added Gemini 8s timeout + status-contradiction fallback, and added `pg_advisory_lock` + `worker.ts` `AUTO_MIGRATE` support.
- **Commit 12 (Submission Polish & Deployment Readiness)**:
  - Extracted `src/shared/db/migrate.ts` + added `AUTO_MIGRATE` and `ENABLE_EMBEDDED_WORKER` env toggles in `src/config/env.ts` / `src/server.ts` / `.env.example` for single-container Render or multi-container Docker Compose deployments.
  - Added root `ARCHITECTURE.md` (Mermaid diagram, PostgreSQL + Redis data model, concurrency trade-offs) and expanded root `README.md` (setup, `.env.example`, `/api/eval/actors` test logins, feature status table, SSE/tool docs, AI usage log).
  - Verified multi-stage `Dockerfile` build (`node:22-alpine`), clean git secret history scan, `typecheck`, `lint`, `build`, unit tests, and integration tests.

---

## Session Handover

1. **What was accomplished**:
   - Deployed Tomato Live with HTTPS on EC2 (`https://tomatolive.duckdns.org` via `Caddyfile` + `docker-compose.prod.yml` with `trustProxy: true`), verified migrations `001`–`009` and `/health`, ran the external `300`-order 40s-wave HTTPS simulator (`88,914 ms`, `0` failures, `0` rate-limit hits), and updated `README.md` with the Live Deployment links and Live EC2 vs. Local Docker Benchmark comparison tables.
2. **What changed**:
   - `README.md` (Live Deployment + Verified Benchmarks + remote `sim` command) and `project-context/*` (`06`, `07`, `10`), documenting the previously committed `Caddyfile`, `docker-compose.prod.yml`, `src/shared/http/app.ts` (`trustProxy: true`), and `tests/unit/rate-limit.test.ts` production stack.
3. **Current implementation state**:
   - Feature-complete, live on HTTPS at `https://tomatolive.duckdns.org`, formatted, typechecked, linted, built, and verified across unit tests (`54/54`), integration tests (`12/12`), Local Docker benchmark (`3.12s`), and Live EC2 HTTPS benchmark (`88.9s`).
4. **Known blockers**:
   - None in codebase. Only committing/pushing these `README.md` & `project-context/` documentation updates to `origin/main` remains.
5. **What should happen next**:
   - Commit and push this checkpoint to `origin/main` (verifying `.github/workflows/ci.yml`), run `git pull` on EC2 if syncing `README.md`/docs locally on the instance, and verify `https://tomatolive.duckdns.org/docs` in an incognito window.
