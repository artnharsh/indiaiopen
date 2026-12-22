# 06 - Development Status

## Current Milestone
**Day 1 — Commit 2 Complete (Foundation, Migrations, Auth/RBAC, OpenAPI & Eval Actors)**

## Completed Functionality
- **Commit 1**: Project architecture, `project-context/`, `AGENTS.md`, Docker Compose, TypeScript/ESLint/Vitest tooling.
- **Commit 2**:
  - Installed dependencies (`package-lock.json` generated).
  - SQL schema migration (`migrations/001_initial_schema.sql`) and idempotent runner (`scripts/migrate.ts`).
  - Zod-validated config (`src/config/env.ts`), structured Pino logger (`src/shared/logger/logger.ts`), consistent `AppError` envelope (`src/shared/errors/app-error.ts`).
  - PostgreSQL pool & `withTransaction` helper (`src/shared/db/pool.ts`), Redis client (`src/shared/redis/client.ts`).
  - JWT signing/verification & RBAC hooks (`src/shared/auth/jwt.ts`) for `customer`, `restaurant`, `rider`, `admin`.
  - Fastify app factory (`src/shared/http/app.ts`) with Zod validation, OpenAPI UI at `/docs`, `/health`, global error & 404 handlers, and `src/server.ts` graceful shutdown.
  - Env-gated `POST /api/eval/actors` (`src/modules/eval/`) returning exact eval schema with batch PostgreSQL `UNNEST` seeding.
  - Unit tests (`tests/unit/auth.test.ts`, `tests/unit/errors-and-eval.test.ts`): 8/8 passing.

## Not Yet Implemented (Application Modules)
- `M2`: Order creation (`Idempotency-Key`), state machine, status transitions (Day 2)
- `M3`: Redis GEO rider location store & 60s offline detection (Day 3)
- `M4`: BullMQ async dispatch worker, 30s timeout cascade, atomic offer accept (Day 3)
- `M5`: SSE live tracking & dynamic ETA (Day 4)
- `M6`: HMAC-SHA256 payment webhook & replay protection (Day 2)
- `M7`: AI support tool-calling & ops delay classifier (Day 4)
- `Bonus`: Redis rate limiting (Day 4)
- `G1` & `G2`: Race integration tests & 200-order/100-rider simulator (Day 5)

---

## Session Handover

1. **What was accomplished**:
   - Completed Day 1 implementation (**Commit 2**): DB migrations, shared infrastructure (`env`, `AppError`, `logger`, `db`, `redis`, `jwt`), Fastify HTTP/OpenAPI server, and `POST /api/eval/actors`.
   - Verified `npm run typecheck`, `npm run lint`, and `npm test` (8/8 unit tests passing).
2. **What changed**:
   - Added `package-lock.json`, `migrations/001_initial_schema.sql`, `scripts/migrate.ts`, `src/config/env.ts`, `src/shared/*`, `src/modules/eval/*`, `src/server.ts`, and `tests/unit/*`.
3. **Current implementation state**:
   - Server compiles, passes lint and unit tests; ready for **Commit 2**.
4. **Known blockers**:
   - Local `.env` not created yet from `.env.example` (required before running `npm run migrate` against Docker Postgres/Redis).
   - `LLM_API_KEY` needed before testing `M7` on Day 4.
5. **What should happen next**:
   - Commit **Commit 2**.
   - Begin **Day 2 (Commit 3)**: Implement `src/modules/orders/` (`POST /api/orders` with `Idempotency-Key`, `GET /api/orders/:id`, `POST /api/orders/:id/status`, strict state machine + unit tests).
