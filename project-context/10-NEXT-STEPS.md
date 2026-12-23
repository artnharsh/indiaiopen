# 10 - Next Steps

## Immediate Next Steps
1. **Commit 7**: Commit `M5` SSE Live Tracking, dynamic ETA, unit tests, and updated `project-context/` docs.
2. **Next — Commit 8 (`M7` Gemini AI Support & Delay Classifier)**:
   - Implement `src/modules/support/` (`support.tools.ts`, `support.classifier.ts`, `support.service.ts`, `support.routes.ts`):
     - `POST /api/support/ask` authenticated for `customer` (own order) and `admin`.
     - Read-only grounded tool functions querying live PostgreSQL (`orders`, `dispatch_offers`, `order_events`) + Redis (`getRiderLocation`, `computeOrderEtaSeconds`).
     - Deterministic delay-reason classifier (`AWAITING_PAYMENT`, `KITCHEN_DELAY`, `NO_RIDER_AVAILABLE`, `DISPATCH_TIMEOUT_CASCADE`, `TRANSIT_DELAY`, `ON_TIME`) shared between Gemini tool calls and ops response metadata.
     - Google Gemini `@google/genai` function-calling loop (never fabricating statuses; safe grounded fallback if `GEMINI_API_KEY` is missing or errors).
   - Add unit tests verifying tool-grounded responses and delay classification; update `11-WALKTHROUGH-QA.md` and stop at **Commit 8**.
3. **Then — Commit 9**: Add env-toggleable (`RATE_LIMIT_ENABLED`) `@fastify/rate-limit` Redis plugin and verify Day 4 build freeze.
