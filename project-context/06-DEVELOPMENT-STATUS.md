# 06 - Development Status

## Current Milestone
**Day 3 Complete (`M4` BullMQ Async Dispatch Worker, 30s Timeout Cascade & Race-Safe Acceptance)**

## Completed Functionality
- **Day 1 (`3415161`, `6e28864`, `3be20e1`, `032ed00`, `a1cbb42`)**: Foundation, migrations, JWT RBAC (`M1`), OpenAPI `/docs`, `/api/eval/actors`, Orders (`M2`), Gemini-only config.
- **Day 2 (`4433338`, `fc23cd4`)**: Payment Webhook (`M6`), Redis GEO Rider Location Store + 60s offline detection (`M3`).
- **Day 3 — Commit 6 (`M4` Async Dispatch & Concurrency Safety)**:
  - BullMQ queue producer (`src/modules/dispatch/dispatch.queue.ts`) wired into `src/server.ts` via `orderHooks.onOrderReady` (never inside HTTP requests).
  - Decoupled background worker (`src/worker.ts` + `src/modules/dispatch/dispatch.worker.ts`) processing `dispatch-order`, 30s delayed `offer-timeout` jobs, and periodic 15s offline rider pruning.
  - Dispatch matching (`src/modules/dispatch/dispatch.service.ts`) combining Redis `GEOSEARCH` + 60s filter with PostgreSQL `FOR UPDATE SKIP LOCKED` + `(active_orders + pending_offers) < capacity` slot reservation and automatic backoff retries on empty supply.
  - Endpoints `GET /api/riders/:id/offers` and `POST /api/riders/:id/offers/:offerId/accept` (`src/modules/riders/riders.routes.ts`) enforcing atomic conditional order claim, capacity check, and late-accept rejection (`409 OFFER_EXPIRED`).
  - Unit tests (`tests/unit/dispatch.test.ts`): 24/24 unit tests passing + live BullMQ/Postgres/Redis dispatch & cascade smoke test verified.

## Not Yet Implemented (Application Modules)
- `M5`: SSE live tracking & dynamic ETA (Day 4)
- `M7`: AI support tool-calling & ops delay classifier (Day 4)
- `Bonus`: Redis rate limiting (Day 4)
- `G1` & `G2`: Race integration tests & 200-order/100-rider simulator (Day 5)

---

## Session Handover

1. **What was accomplished**:
   - Completed Day 3 (`M4`): BullMQ async dispatch queue/worker, 30s offer timeout cascade, `GET /api/riders/:id/offers`, and race-safe `POST /api/riders/:id/offers/:offerId/accept`.
   - Verified `npm run build`, `npm run typecheck`, `npm run lint`, `npm test` (24/24), and live BullMQ + Postgres + Redis end-to-end dispatch/cascade smoke test.
2. **What changed**:
   - Added `src/modules/dispatch/dispatch.queue.ts`, `dispatch.service.ts`, `dispatch.worker.ts`, `src/worker.ts`, `tests/unit/dispatch.test.ts`; updated `src/modules/riders/riders.routes.ts`, `src/shared/http/app.ts`, and `src/server.ts`.
3. **Current implementation state**:
   - `M1`, `M2`, `M3`, `M4`, `M6`, and `/api/eval/actors` are complete and verified. Ready for **Commit 6** (end of Day 3).
4. **Known blockers**:
   - `GEMINI_API_KEY` needed before live testing `M7` AI Support on Day 4.
5. **What should happen next**:
   - Commit **Commit 6**.
   - Begin **Day 4**: `Commit 7` (`M5` SSE live tracking + dynamic ETA), `Commit 8` (`M7` Gemini AI support with grounded tool calls + delay classifier), and `Commit 9` (Bonus Redis rate limiting).
