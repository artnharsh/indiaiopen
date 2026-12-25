# 09 - Known Issues & Risks

## Current Known Limitations & Deliberate Scope Boundaries

1. **No menu/item catalog pricing table (brief-driven)**: `POST /api/eval/actors` seeds `riders`, `restaurants`, and `customers` without menu records, so `POST /api/orders` accepts client-provided `total` (or summed item prices); `POST /api/payments/webhook` enforces `amount` matching `order.total` (`±0.01`).
2. **In-transit rider silence (`PICKED_UP`)**: Pre-pickup `READY` orders whose assigned rider goes offline >= `RIDER_OFFLINE_SECONDS` are automatically released and re-dispatched by `releaseOfflinePrePickupOrders` in the 2s worker sweep. Once an order is `PICKED_UP` (food in transit), automatic reassignment is intentionally not triggered; `GET /api/support/ops/delays` surfaces `RIDER_OFFLINE_OR_STALE` for ops intervention.
3. **Demo credentials & eval hooks**: `SEED_DEMO_USERS=true` seeds test accounts (`DEMO_USER_PASSWORD`); `ENABLE_EVAL_HOOKS` and `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test` match automated grading requirements. Rotate secrets and disable `ENABLE_EVAL_HOOKS` / `SEED_DEMO_USERS` for non-eval production deployments.

## Tracked Risks & Mitigations

1. **Local host port collisions (`5432`/`6379`)**: Other containers occupy `5432`/`6379` locally; `docker-compose.yml` supports `POSTGRES_PORT` and `REDIS_PORT` overrides (`5433`/`6380` in local `.env`).
2. **External LLM availability (`M7`)**: Live `gemini-3.5-flash-lite` verified; on API quota/network failures, `POST /api/support/ask` falls back to deterministic tool-grounded responses without fabricating order state.
3. **Webhook clock skew (`M6`)**: `X-Signature` allows `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` (default `300s`) while rejecting stale/replayed timestamps.
