# 10 - Next Steps

## Immediate Next Steps
1. **Commit 3**: Commit the Orders module (`M2`), unit tests, and updated `project-context/` docs.
2. **Continue Day 2 — Commit 4 (`M6` Payment Webhook)**:
   - Configure raw body preservation on `/api/payments/webhook` in Fastify so HMAC-SHA256 is computed over exact raw request bytes (`"<t>.<raw body>"`).
   - Implement `src/modules/payments/` (`POST /api/payments/webhook`):
     - Parse `X-Signature: t=<unix seconds>,v1=<hex>`.
     - Verify timestamp within `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` and constant-time `crypto.timingSafeEqual` against `PAYMENT_WEBHOOK_SECRET`.
     - Deduplicate via `payment_events` primary key (`event_id`) inside a transaction.
     - On `payment.succeeded`, verify order exists and atomically update `payment_status = 'SUCCEEDED'` and advance `PLACED -> ACCEPTED` + append `order_events`.
   - Add unit tests for valid signatures, tampered bodies, wrong secrets, stale timestamps, and duplicate replays; update `11-WALKTHROUGH-QA.md` and stop at **Commit 4**.
