# 10 - Next Steps

## Immediate Next Steps (Start of Day 2)
1. **Start Day 2 — Commit 4 (`M6` Payment Webhook)**:
   - Configure raw body preservation on `/api/payments/webhook` in Fastify so HMAC-SHA256 is computed over exact raw request bytes (`"<t>.<raw body>"`).
   - Implement `src/modules/payments/` (`POST /api/payments/webhook`):
     - Parse `X-Signature: t=<unix seconds>,v1=<hex>`.
     - Verify timestamp within `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` and constant-time `crypto.timingSafeEqual` against `PAYMENT_WEBHOOK_SECRET`.
     - Deduplicate via `payment_events` primary key (`event_id`) inside a transaction.
     - On `payment.succeeded`, verify order exists and atomically update `payment_status = 'SUCCEEDED'` and advance `PLACED -> ACCEPTED` + append `order_events`.
   - Add unit tests for valid signatures, tampered bodies, wrong secrets, stale timestamps, and duplicate replays; update `11-WALKTHROUGH-QA.md` and stop at **Commit 4**.
2. **Then Day 2 — Commit 5 (`M3` Rider Location Store)**:
   - Implement `POST /api/riders/:id/location` using Redis pipeline (`GEOADD riders:geo`, `ZADD riders:last_seen`, `HSET rider:pos:{id}`) with 60s offline exclusion.
