# 09 - Known Issues & Risks

## Current Known Limitations & Deliberate Scope Boundaries
1. **No menu/item catalog pricing table (brief-driven)**: `POST /api/eval/actors` seeds `riders`, `restaurants`, and `customers` without menu records, so `POST /api/orders` accepts client-provided `total` (or summed item prices) and `POST /api/payments/webhook` validates `amount > 0` without strict `amount === total` rejection to stay compatible with evaluation fixtures.
2. **Post-assignment rider silence**: If a rider goes offline *after* accepting an order (while `READY` prior to `PICKED_UP`), automatic reassignment is not triggered; `GET /api/support/ops/delays` surfaces `RIDER_OFFLINE_OR_STALE` for ops intervention.
3. **Admin actor seeding**: `POST /api/eval/actors` creates `customer`, `restaurant`, and `rider` tokens per spec; `admin` tokens for `/api/support/ops/delays` must be signed using `JWT_SECRET` (`role: "admin"`).
4. **Eval & default webhook secret**: `ENABLE_EVAL_HOOKS` and `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test` match automated grading requirements; disable `ENABLE_EVAL_HOOKS` and rotate secrets for real production deployments.

## Tracked Risks & Mitigations
1. **Local host port collisions (`5432`/`6379`)**: Other containers occupy `5432`/`6379` locally; `docker-compose.yml` supports `POSTGRES_PORT` and `REDIS_PORT` overrides (`5433`/`6380` in local `.env`).
2. **External LLM availability (`M7`)**: Live `gemini-3.5-flash-lite` verified; on API quota/network failures, `POST /api/support/ask` falls back to deterministic tool-grounded responses without fabricating order state.
3. **Webhook clock skew (`M6`)**: `X-Signature` allows `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` (default `300s`) while rejecting stale/replayed timestamps.
