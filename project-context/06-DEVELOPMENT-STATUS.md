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
- **Testing & Benchmarks (`G1`, `G2`)**:
  - `tests/unit/*`: 9 test files, 43/43 unit tests passing
  - `tests/integration/dispatch-races.integration.test.ts`: 7/7 real PostgreSQL/Redis/BullMQ concurrency tests passing in `6.06s`
  - `scripts/simulate.ts`: Verified `300` orders across `100` moving riders in **`2,963 ms` (`101.25 orders/sec`, `742.8 httpReq/sec`)** with polling (`offerAccept` `p95: 94.7 ms`, `0` wasted retries), **`2,856 ms` (`105.04 orders/sec`)** in SSE push mode, and **`12,690 ms` (`23.64 orders/sec`)** under `5s` saturated deliveries (`0` double assignments, `0` capacity violations, `0` rate-limit rejections)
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
   - Completed full P0 + P1 + Auth Login hardening AND contract-safe **Peak Performance Optimization** (`43/43` unit tests, `7/7` real integration race tests in `6.06s`, `101.25 orders/sec` polling & `105.04 orders/sec` SSE push across 300 orders / 100 riders, and `12.69s` under 5s delivery saturation).
2. **What changed**:
   - Migrations `002_auth_credentials.sql` through `006_exact_capacity_offer.sql`, single-RTT hot paths (`orders.service.ts`, `payments.service.ts`, `dispatch.service.ts`), Redis Lua geo (`riders.location.ts`), Redis offer/tracking caches & safe `TrackingHub` ready-check fix (`tracking.service.ts`), JWT verification cache (`jwt.ts`, `app.ts`), eval idle pre-seeding (`eval.service.ts`), additive `/api/riders/:id/offers/stream` (`riders.routes.ts`), `src/cluster.ts` (`start:cluster`), expanded simulator & unit/integration tests, and synced `README.md` + `project-context/`.
3. **Current implementation state**:
   - Feature-complete, Prettier-formatted, typechecked, linted, built, verified end-to-end with local Postgres (`max_connections=300` in Compose, safe `PG_POOL_MAX=35` default) & Redis, and demo accounts seeded (`admin@tomato.local`, `customer@tomato.local`, `restaurant@tomato.local`, `rider@tomato.local`).
4. **Known blockers**:
   - None in codebase. Live deployment and public GitHub push remain for submission.
5. **What should happen next**:
   - Commit the checkpoint, push to `origin/main`, deploy live with required env flags, and verify `/`, `/health`, `/docs`, and `POST /api/auth/login` in an incognito window.
