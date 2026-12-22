# 10 - Next Steps

## Immediate Next Steps
1. **Commit 2**: Stage and commit the Day 1 foundation (`migrations/`, `scripts/migrate.ts`, `src/config/`, `src/shared/`, `src/modules/eval/`, `src/server.ts`, `tests/unit/`, `package-lock.json`, `project-context/`).
2. **Start Day 2 — Commit 3 (`M2` Orders & State Machine)**:
   - Implement `src/modules/orders/` (`orders.service.ts`, `orders.routes.ts`, `orders.state-machine.ts`).
   - Support `POST /api/orders` with `Idempotency-Key` header (atomic `idempotency_keys` lookup/insert + request hash mismatch check).
   - Support `GET /api/orders/:id` (RBAC scoped to owning customer/restaurant/assigned rider/admin, returning `id`, `status`, `total`).
   - Support `POST /api/orders/:id/status` enforcing legal transitions (`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`, cancellation rules, and payment gating).
   - Add unit tests for order state machine and idempotency, update `11-WALKTHROUGH-QA.md`, and stop at **Commit 3**.
