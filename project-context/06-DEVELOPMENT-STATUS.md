# 06 - Development Status

## Current Milestone

**Post-Commit-12 Hardening Complete — P0 + P1 + Auth Login Verified**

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
  - `tests/unit/*`: 9 test files, 39/39 unit tests passing
  - `tests/integration/dispatch-races.integration.test.ts`: 7/7 real PostgreSQL/Redis/BullMQ concurrency tests passing
  - `scripts/simulate.ts`: Verified `300` orders across `100` moving riders in `4.53s` (`18.45s` under 5s full-capacity delivery saturation, `0` double assignments, `0` capacity violations, `0` rate-limit rejections)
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
   - Completed all **P0 + P1 + Auth Login** reliability, security, and scaling fixes plus earlier post-review dispatch/SSE hardening (`39/39` unit tests, `7/7` integration tests, and realistic `5s`-delivery `300`-order / `100`-rider load benchmarks passing).
2. **What changed**:
   - Added Auth Login & demo seeding (`migrations/002_auth_credentials.sql`, `src/shared/auth/password.ts`, `src/modules/auth/*`, `scripts/seed.ts`), P0 dispatch/payment/state fixes (`src/modules/dispatch/*`, `src/modules/riders/riders.location.ts`, `src/modules/payments/payments.service.ts`, `src/modules/orders/*`), P1 `TrackingHub` SSE multiplexer + `rider:idle` cache + Gemini 8s timeout/guard (`src/modules/tracking/*`, `src/modules/support/support.service.ts`), advisory-locked `AUTO_MIGRATE` (`src/shared/db/migrate.ts`, `src/worker.ts`), expanded integration/simulator suites, `README.md`, and `project-context/*`.
3. **Current implementation state**:
   - All mandatory (`M1`–`M7`), good-to-have (`G1`–`G2`), bonus rate limiting, and audit reliability fixes are implemented, formatted cleanly with Prettier, typechecked across `src/` + `tests/` + `scripts/`, linted, built, and verified against live PostgreSQL and Redis.
4. **Known blockers**:
   - None in codebase. Live cloud deployment (e.g., Render) and public GitHub repository check remain for submission.
5. **What should happen next**:
   - Stage and commit this hardening checkpoint, push to `origin/main`, deploy live with `ENABLE_EVAL_HOOKS=true`, `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`, `ENABLE_EMBEDDED_WORKER=true`, `AUTO_MIGRATE=true`, `RATE_LIMIT_MAX=3000`, and verify `/`, `/health`, `/docs`, and `POST /api/auth/login` in an incognito browser window.
