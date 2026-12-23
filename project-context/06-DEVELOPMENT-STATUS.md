# 06 - Development Status

## Current Milestone
**Day 4 — Commit 7 Complete (`M5` SSE Live Tracking & Dynamic ETA)**

## Completed Functionality
- **Day 1 (`3415161`, `6e28864`, `3be20e1`, `032ed00`, `a1cbb42`)**: Foundation, migrations, JWT RBAC (`M1`), OpenAPI `/docs`, `/api/eval/actors`, Orders (`M2`), Gemini-only config.
- **Day 2 (`4433338`, `fc23cd4`)**: Payment Webhook (`M6`), Redis GEO Rider Location Store + 60s offline detection (`M3`).
- **Day 3 (`Commit 6`)**: BullMQ Async Dispatch Worker, 30s Timeout Cascade, `GET /api/riders/:id/offers`, atomic `POST /api/riders/:id/offers/:offerId/accept` (`M4`).
- **Day 4 — Commit 7 (`M5` Live Tracking & Dynamic ETA)**:
  - Haversine distance & stage-aware ETA calculator (`src/modules/tracking/tracking.eta.ts`).
  - Redis Pub/Sub publisher (`order:track:{orderId}`) wired into `orderHooks.onOrderStatusChanged` and `riderLocationHooks.onRiderLocationUpdated` in `src/server.ts` (`src/modules/tracking/tracking.service.ts`).
  - SSE streaming endpoint `GET /api/orders/:id/track` (`src/modules/tracking/tracking.routes.ts`) enforcing order ownership, emitting initial snapshot + live status/location/ETA frames + 15s heartbeats, with clean Redis subscriber teardown on disconnect.
  - Unit tests (`tests/unit/tracking.test.ts`): 27/27 unit tests passing + live SSE HTTP smoke test verified (`snapshot` + live `status` transition events).

## Not Yet Implemented (Application Modules)
- `M7`: Gemini AI support tool-calling & ops delay classifier (`Commit 8`)
- `Bonus`: Toggleable Redis rate limiting (`Commit 9`)
- `G1` & `G2`: Race integration tests & 200-order/100-rider simulator (`Day 5`)

---

## Session Handover

1. **What was accomplished**:
   - Implemented `M5` SSE Live Tracking (`GET /api/orders/:id/track`), Haversine dynamic ETA, and Redis Pub/Sub broadcast on status changes & 5s rider GPS updates.
   - Verified `npm run build`, `npm run typecheck`, `npm run lint`, `npm test` (27/27), and live HTTP SSE smoke test.
2. **What changed**:
   - Added `src/modules/tracking/tracking.eta.ts`, `tracking.service.ts`, `tracking.routes.ts`, `tests/unit/tracking.test.ts`; wired `/api/orders/:id/track` in `src/shared/http/app.ts` and tracking hooks in `src/server.ts`.
3. **Current implementation state**:
   - `M1`–`M6` and `/api/eval/actors` are complete and verified. Ready for **Commit 7**.
4. **Known blockers**:
   - `GEMINI_API_KEY` needed in `.env` before live testing `M7` AI Support in Commit 8.
5. **What should happen next**:
   - Commit **Commit 7**, then implement **Commit 8 (`M7` Gemini AI Support & Delay Classifier)** and **Commit 9 (`RATE_LIMIT_ENABLED` env-toggleable Bonus Rate Limiting)**.
