# 06 - Development Status

## Current Milestone
**Day 2 — Commit 4 Complete (`M6` Payment Webhook HMAC Verification & Idempotency)**

## Completed Functionality
- **Day 1 (`3415161`, `6e28864`, `3be20e1`, `032ed00`, `a1cbb42`)**:
  - Architecture, `project-context/`, `AGENTS.md`, Docker Compose, TypeScript/ESLint/Vitest tooling.
  - PostgreSQL migrations (`001_initial_schema.sql`), shared core (`env`, `AppError`, `pg`, `ioredis`, JWT RBAC `M1`), OpenAPI `/docs`, `/health`, and `POST /api/eval/actors`.
  - Orders module (`M2` — `POST /api/orders` with `Idempotency-Key` + advisory lock, `GET /api/orders/:id`, `POST /api/orders/:id/status` state machine + payment gate).
  - Gemini-only config (`@google/genai`, `GEMINI_API_KEY`, `GEMINI_MODEL`).
- **Day 2 — Commit 4 (`M6` Payment Webhook)**:
  - Encapsulated raw-body JSON content parser in `src/modules/payments/payments.routes.ts` preserving exact request bytes for HMAC verification.
  - Constant-time HMAC-SHA256 verification (`X-Signature: t=<unix seconds>,v1=<hex>`) and replay timestamp window check in `src/modules/payments/payments.signature.ts`.
  - Idempotent webhook ledger (`payment_events`) and atomic `PLACED -> ACCEPTED` transition (`payment_status = 'SUCCEEDED'`) in `src/modules/payments/payments.service.ts`.
  - Unit tests (`tests/unit/payments.test.ts`): 17/17 total unit tests passing; live Postgres/Redis smoke check verified (`401` forged/stale, `200` valid + duplicate idempotent replay).

## Not Yet Implemented (Application Modules)
- `M3`: Redis GEO rider location store & 60s offline detection (Commit 5 — Day 2)
- `M4`: BullMQ async dispatch worker, 30s timeout cascade, atomic offer accept (Day 3)
- `M5`: SSE live tracking & dynamic ETA (Day 4)
- `M7`: AI support tool-calling & ops delay classifier (Day 4)
- `Bonus`: Redis rate limiting (Day 4)
- `G1` & `G2`: Race integration tests & 200-order/100-rider simulator (Day 5)

---

## Session Handover

1. **What was accomplished**:
   - Implemented `M6` Payment Webhook (`POST /api/payments/webhook`), signature parser/verifier, idempotent `payment_events` processing, and unit + live Postgres smoke tests.
2. **What changed**:
   - Added `src/modules/payments/payments.signature.ts`, `payments.service.ts`, `payments.routes.ts`, `tests/unit/payments.test.ts`, and wired `/api/payments` in `src/shared/http/app.ts`.
3. **Current implementation state**:
   - `npm run build`, `npm run typecheck`, `npm run lint`, `npm test` (17/17), and live Postgres/Redis webhook smoke check all pass. Ready for **Commit 4**.
4. **Known blockers**:
   - `GEMINI_API_KEY` needed before testing live `M7` AI Support on Day 4.
5. **What should happen next**:
   - Commit **Commit 4**, then continue **Day 2 (Commit 5)**: `M3` Rider Location Store (`POST /api/riders/:id/location` using Redis pipeline `GEOADD` + 60s `last_seen` ZSET + offline detection).
