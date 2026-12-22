# 06 - Development Status

## Current Milestone
**Day 1 Complete & Verified Live (`M1`, `/api/eval/actors`, `M2`, Migrations, Docker Postgres & Redis)**

## Completed Functionality
- **Commit 1 (`3415161`)**: Project architecture, `project-context/`, `AGENTS.md`, Docker Compose, TypeScript/ESLint/Vitest tooling.
- **Commit 2 (`6e28864`)**: Migrations, env/logger/errors, PostgreSQL/Redis clients, JWT RBAC (`M1`), Fastify `/docs`, `/health`, and `POST /api/eval/actors`.
- **Commit 3 (`3be20e1`)**: Orders module (`M2`) — `POST /api/orders` (`Idempotency-Key` + advisory lock), `GET /api/orders/:id`, `POST /api/orders/:id/status` (strict state machine + payment gate).
- **Day 1 Live Verification**:
  - Made `docker-compose.yml` host ports configurable via `POSTGRES_PORT` / `REDIS_PORT` (avoiding collision with existing `5432`/`6379` services; local `.env` uses `5433`/`6380`).
  - Started `tomato-postgres` and `tomato-redis` healthy containers and applied `001_initial_schema.sql` (`npm run migrate`).
  - Verified live `/health` (`200`), `/docs/json` (`200`), `/api/eval/actors` (`201`), idempotent `/api/orders` replay (`201`, identical `id`), and `PAYMENT_REQUIRED` gate (`409`).

## Not Yet Implemented (Application Modules)
- `M6`: HMAC-SHA256 payment webhook & replay protection (Day 2)
- `M3`: Redis GEO rider location store & 60s offline detection (Day 2)
- `M4`: BullMQ async dispatch worker, 30s timeout cascade, atomic offer accept (Day 3)
- `M5`: SSE live tracking & dynamic ETA (Day 4)
- `M7`: AI support tool-calling & ops delay classifier (Day 4)
- `Bonus`: Redis rate limiting (Day 4)
- `G1` & `G2`: Race integration tests & 200-order/100-rider simulator (Day 5)

---

## Session Handover

1. **What was accomplished**:
   - Completed all Day 1 deliverables (`M1`, `/api/eval/actors`, `M2`) and verified live PostgreSQL + Redis migrations and endpoint smoke checks.
2. **What changed**:
   - Updated `docker-compose.yml` and `.env.example` with `POSTGRES_PORT` and `REDIS_PORT` overrides; created local gitignored `.env`; updated `project-context/` to align Day 1 vs Day 2–5 schedule.
3. **Current implementation state**:
   - Build (`npm run build`), `typecheck`, `lint`, `test` (15/15 unit tests), `npm run migrate`, and live Postgres/Redis smoke checks all pass.
4. **Known blockers**:
   - `GEMINI_API_KEY` needed before testing live `M7` AI Support on Day 4.
5. **What should happen next**:
   - Commit the minor Day 1 verification/port-config update (if desired), then start **Day 2 (Commit 4)**: `M6` Payment Webhook (`POST /api/payments/webhook` HMAC-SHA256 verification, replay window, idempotency, `PLACED -> ACCEPTED`).
