# 06 - Development Status

## Current Milestone
**Day 2 Complete (`M6` Payment Webhook + `M3` Rider Location Store)**

## Completed Functionality
- **Day 1 (`3415161`, `6e28864`, `3be20e1`, `032ed00`, `a1cbb42`)**: Foundation, `project-context/`, `AGENTS.md`, Docker Compose, PostgreSQL migrations, JWT RBAC (`M1`), OpenAPI `/docs`, `/api/eval/actors`, Orders (`M2`), Gemini-only config.
- **Day 2 — Commit 4**: `M6` Payment Webhook (`POST /api/payments/webhook` raw-body HMAC-SHA256 `X-Signature`, replay window, `payment_events` idempotency, atomic `PLACED -> ACCEPTED`).
- **Day 2 — Commit 5**: `M3` Rider Location Store:
  - `POST /api/riders/:id/location` and `GET /api/riders/:id/location` (`src/modules/riders/riders.routes.ts`).
  - Single-roundtrip Redis pipeline (`GEOADD riders:geo`, `ZADD riders:last_seen`, `HSET rider:pos:{id}`, `EXPIRE`) in `src/modules/riders/riders.location.ts`.
  - Nearest-rider geospatial search (`GEOSEARCH` + batch `ZMSCORE`) with automatic 60-second offline filtering and lazy stale-rider pruning (`findNearbyOnlineRiders`, `pruneOfflineRiders`).
  - Unit tests (`tests/unit/riders.test.ts`): 20/20 total unit tests passing + live Redis GEO/pruning smoke test verified.

## Not Yet Implemented (Application Modules)
- `M4`: BullMQ async dispatch worker, 30s timeout cascade, `GET /api/riders/:id/offers`, atomic `POST /api/riders/:id/offers/:offerId/accept` (Day 3)
- `M5`: SSE live tracking & dynamic ETA (Day 4)
- `M7`: AI support tool-calling & ops delay classifier (Day 4)
- `Bonus`: Redis rate limiting (Day 4)
- `G1` & `G2`: Race integration tests & 200-order/100-rider simulator (Day 5)

---

## Session Handover

1. **What was accomplished**:
   - Completed all Day 2 deliverables (`M6` Payment Webhook + `M3` Rider Location Store).
   - Verified `npm run build`, `npm run typecheck`, `npm run lint`, `npm test` (20/20), and live Redis GEO + 60s offline pruning smoke check.
2. **What changed**:
   - Added `src/modules/riders/riders.location.ts`, `riders.routes.ts`, `tests/unit/riders.test.ts`, and wired `/api/riders` in `src/shared/http/app.ts`.
3. **Current implementation state**:
   - `M1`, `M2`, `M3`, `M6`, and `/api/eval/actors` are complete and tested. Ready for **Commit 5** (end of Day 2).
4. **Known blockers**:
   - `GEMINI_API_KEY` needed before testing live `M7` AI Support on Day 4.
5. **What should happen next**:
   - Commit **Commit 5**.
   - Begin **Day 3 (Commit 6 — `M4` Async Dispatch & Race-Safe Acceptance)**: BullMQ queue + `src/worker.ts`, `onOrderReady` enqueue, `GEOSEARCH` + DB capacity filter, 30s delayed `offer:timeout` cascade, `GET /api/riders/:id/offers`, and atomic `POST /api/riders/:id/offers/:offerId/accept`.
