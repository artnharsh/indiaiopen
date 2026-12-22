# 06 - Development Status

## Current Milestone
**Day 2 — Commit 3 Complete (Orders Module `M2`: Idempotency & State Machine)**

## Completed Functionality
- **Commit 1**: Project architecture, `project-context/`, `AGENTS.md`, Docker Compose, TypeScript/ESLint/Vitest tooling.
- **Commit 2**: Migrations, env/logger/errors, PostgreSQL/Redis clients, JWT RBAC (`M1`), Fastify `/docs`, `/health`, and `POST /api/eval/actors`.
- **Commit 3**:
  - Order state machine (`src/modules/orders/orders.state-machine.ts`) enforcing `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED` + `CANCELLED` transitions, role/ownership checks, payment gating (`PLACED -> ACCEPTED`), and rider assignment requirement (`READY -> PICKED_UP`).
  - Idempotent order creation (`POST /api/orders` with `Idempotency-Key` header + `pg_advisory_xact_lock` + payload hash conflict checks).
  - Order retrieval (`GET /api/orders/:id`) and transactional status transition (`POST /api/orders/:id/status` with `FOR UPDATE` row locking, `riders.active_orders` release on terminal states, and decoupled `onOrderReady` hook).
  - Unit tests (`tests/unit/orders.test.ts`): 15/15 total unit tests passing.

## Not Yet Implemented (Application Modules)
- `M6`: HMAC-SHA256 payment webhook & replay protection (Commit 4)
- `M3`: Redis GEO rider location store & 60s offline detection (Day 3)
- `M4`: BullMQ async dispatch worker, 30s timeout cascade, atomic offer accept (Day 3)
- `M5`: SSE live tracking & dynamic ETA (Day 4)
- `M7`: AI support tool-calling & ops delay classifier (Day 4)
- `Bonus`: Redis rate limiting (Day 4)
- `G1` & `G2`: Race integration tests & 200-order/100-rider simulator (Day 5)

---

## Session Handover

1. **What was accomplished**:
   - Implemented the `orders` module (`M2`): `POST /api/orders`, `GET /api/orders/:id`, `POST /api/orders/:id/status`, strict state machine, and idempotency handling.
   - Verified `npm run typecheck`, `npm run lint`, and `npm test` (3 test files, 15/15 unit tests passing).
2. **What changed**:
   - Added `src/modules/orders/orders.state-machine.ts`, `orders.service.ts`, `orders.routes.ts`, `tests/unit/orders.test.ts`, and wired `ordersRoutes` in `src/shared/http/app.ts`.
3. **Current implementation state**:
   - `M1`, `/api/eval/actors`, and `M2` are complete and tested; ready for **Commit 3**.
4. **Known blockers**:
   - None for Commit 4 (`M6` Payment Webhook).
5. **What should happen next**:
   - Commit **Commit 3**.
   - Implement **Day 2 (Commit 4)**: `src/modules/payments/` (`POST /api/payments/webhook` with raw-body HMAC-SHA256 `X-Signature` verification, replay window, idempotent `payment_events` ledger, and atomic `PLACED -> ACCEPTED` transition).
