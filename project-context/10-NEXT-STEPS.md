# 10 - Next Steps

## Immediate Next Steps (Start of Day 3)
1. **Commit 5**: Commit `M3` Rider Location Store, unit tests, and updated `project-context/` docs (completes Day 2).
2. **Start Day 3 — Commit 6 (`M4` Async Dispatch & Race-Safe Acceptance)**:
   - Implement `src/modules/dispatch/`:
     - BullMQ queue producer (`dispatch:order` & delayed 30s `offer:timeout`) wired via `orderHooks.onOrderReady`.
     - Worker entrypoint (`src/worker.ts`) processing dispatch jobs outside HTTP requests.
     - Query `findNearbyOnlineRiders` -> filter PostgreSQL `riders` where `active_orders < capacity` -> insert 30s `PENDING` offer -> schedule 30s delayed timeout job.
     - Timeout cascade: atomically transition `PENDING -> EXPIRED` (only if still `PENDING` and `expires_at <= NOW()`) and re-enqueue next eligible rider (excluding prior attempts).
     - `GET /api/riders/:id/offers` returning `{"offers": [{"offer_id", "order_id"}]}` for active unexpired offers.
     - `POST /api/riders/:id/offers/:offerId/accept`: single atomic transaction verifying `offer` (`PENDING`, unexpired), `order` (`READY`, `rider_id IS NULL`), `rider` (`active_orders < capacity`), claiming order & expiring sibling offers.
   - Add unit tests for double-accept race & late accept after 30s timeout; update `11-WALKTHROUGH-QA.md` (marking Q1 and Q2 implemented!) and stop at **Commit 6**.
