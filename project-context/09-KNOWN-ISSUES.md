# 09 - Known Issues & Risks

## Current Known Limitations & Deliberate Scope Boundaries

1. **No menu/item catalog pricing table (brief-driven)**: `POST /api/eval/actors` seeds `riders`, `restaurants`, and `customers` without menu records, so `POST /api/orders` accepts client-provided `total` (or summed item prices); `POST /api/payments/webhook` enforces `amount` matching `order.total` (`±0.01`).
2. **In-transit rider silence (`PICKED_UP`)**: Pre-pickup `READY` orders whose assigned rider goes offline >= `RIDER_OFFLINE_SECONDS` are automatically released (cancelling the prior `ACCEPTED` offer so another rider can accept cleanly) and re-dispatched by `releaseOfflinePrePickupOrders` in the 2s worker sweep. Once an order is `PICKED_UP` (food in transit), automatic reassignment is intentionally not triggered; `GET /api/support/ops/delays` surfaces `RIDER_OFFLINE_OR_STALE` for ops intervention.
3. **Demo credentials & eval hooks**: `SEED_DEMO_USERS=true` seeds non-admin demo accounts (`DEMO_USER_PASSWORD`) and only seeds `admin@tomato.local` when private `ADMIN_SEED_PASSWORD` is explicitly configured; `PAYMENT_WEBHOOK_SECRET` is required in the environment (no default in source). Rotate secrets and disable `ENABLE_EVAL_HOOKS` / `SEED_DEMO_USERS` for non-eval production deployments.
4. **Same-restaurant batching & AI status-phrase guard scoping**: Same-restaurant batching prefers a rider already holding an active order at that restaurant only when within `1.0 km` (`009_batching_distance_cap.sql`, so distant batched riders do not skip the nearest free rider), and per-order Haversine ETA does not compute multi-stop route detours. In `POST /api/support/ask`, `modelToolCalls > 0` guarantees tools ran, while `isAnswerStatusConsistent` specifically checks explicit contradictory status phrases (`status is X`, `currently X`, `state is X`) rather than arbitrary free-form phrasing.

## Tracked Risks & Mitigations

1. **Local host port collisions (`5432`/`6379`)**: Other containers occupy `5432`/`6379` locally; `docker-compose.yml` supports `POSTGRES_PORT` and `REDIS_PORT` overrides (`5433`/`6380` in local `.env`).
2. **External LLM availability (`M7`)**: Live `gemini-3.5-flash-lite` verified; on API quota/network failures, `POST /api/support/ask` falls back to deterministic tool-grounded responses without fabricating order state.
3. **Webhook clock skew (`M6`)**: `X-Signature` allows `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` (default `300s`) while rejecting stale/replayed timestamps.
