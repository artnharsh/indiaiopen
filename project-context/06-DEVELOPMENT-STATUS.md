# 06 - Development Status

## Current Milestone
**Day 5 Prep — Commit 10 Complete (`G1` Integration & Dispatch Race Tests + Concurrency Fixes)**

## Completed Functionality
- **Days 1–4 (`3415161` through `b0fe503`)**: Full backend built & unit-tested (`M1`–`M7`, `/api/eval/actors`, Bonus env-toggleable Redis rate limiting, root `GET /`).
- **Commit 10 (`G1` Integration & Race Tests)**:
  - Real PostgreSQL + Redis + BullMQ integration suite (`tests/integration/dispatch-races.integration.test.ts`, 5/5 passing in 3.27s):
    - 10 concurrent identical `POST /api/orders` idempotency race -> 1 row created.
    - 10 concurrent `POST /api/riders/:id/offers/:offerId/accept` race -> 1 success (`200`), 9 conflicts (`409`).
    - Real BullMQ delayed offer timeout cascade -> expires offer 1, cascades to rider 2, rejects late accept (`409 OFFER_EXPIRED`).
    - 60s offline exclusion under dispatch.
    - 15 parallel `READY` orders across 10 riders -> assigned in 1.46s with 0 double assignments and 0 over-capacity.
  - **Real Bugs Caught & Fixed by Integration Tests**:
    - Fixed BullMQ `jobId` colon rejection (`offer-timeout_${offerId}` instead of `offer-timeout:${offerId}` in `src/modules/dispatch/dispatch.queue.ts`).
    - Fixed multi-rider lock contention in `dispatchOrderToNearestRider` (`LIMIT 1 FOR UPDATE OF r SKIP LOCKED` over `UNNEST($1::uuid[]) WITH ORDINALITY` in `src/modules/dispatch/dispatch.service.ts`) so concurrent workers lock only 1 candidate rider row instead of locking all nearby riders simultaneously.

## Remaining Work
- `G2`: 200+ orders & 100 moving riders simulator script + benchmark verification (`Commit 11`)
- Root `ARCHITECTURE.md` (diagram, data model, trade-offs), expanded `README.md` (setup, `.env.example`, test logins, feature status, AI usage log), secret scan & live deployment (`Commit 12`)

---

## Session Handover

1. **What was accomplished**:
   - Wrote and passed real Postgres/Redis/BullMQ integration race suite (`G1`, 5/5 tests) and fixed 2 real concurrency bugs caught during parallel testing (`jobId` format + single-row `LIMIT 1 FOR UPDATE OF r SKIP LOCKED`).
2. **What changed**:
   - Added `tests/integration/dispatch-races.integration.test.ts`; updated `src/modules/dispatch/dispatch.queue.ts`, `src/modules/dispatch/dispatch.service.ts`, and `project-context/`.
3. **Current implementation state**:
   - 33/33 unit tests + 5/5 integration tests + `typecheck` + `lint` + `build` all pass. Ready for **Commit 10**.
4. **Known blockers**:
   - None.
5. **What should happen next**:
   - Commit **Commit 10**.
   - Next (**Commit 11 — `G2`**): Build `scripts/simulate.ts` simulating 100 moving riders (5s GPS pings) and 200–300 orders over HTTP against the live API + worker, and verify zero double assignment and zero capacity violations.
