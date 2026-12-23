# 10 - Next Steps

## Immediate Next Steps (Start of Day 4)
1. **Commit 6**: Commit `M4` Async Dispatch Worker, offer endpoints, unit tests, and updated `project-context/` docs (completes Day 3).
2. **Start Day 4 — Commit 7 (`M5` Live Tracking & Dynamic ETA)**:
   - Implement `src/modules/tracking/` (`tracking.service.ts`, `tracking.routes.ts`):
     - `GET /api/orders/:id/track` (SSE stream) enforcing order ownership (`customer`, `admin`), sending immediate snapshot + ETA, subscribing to Redis Pub/Sub `order:track:{orderId}`, and sending periodic heartbeats.
     - Wire `orderHooks.onOrderStatusChanged` and `riderLocationHooks.onRiderLocationUpdated` in `src/server.ts` and `src/worker.ts` so status updates, rider assignment, and 5s GPS pings dynamically recompute Haversine/speed-based ETA and broadcast over Redis Pub/Sub.
3. **Day 4 — Commit 8 (`M7` Gemini AI Support & Delay Classifier)** + **Commit 9 (Bonus Rate Limiting)**.
