# 06 - Development Status

## Current Milestone
**Build Phase Complete (Commit 9 — Env-Toggleable Rate Limiting + Root Info Route)**

## Completed Functionality
- **Day 1 (`3415161`, `6e28864`, `3be20e1`, `032ed00`, `a1cbb42`)**: Foundation, migrations, JWT RBAC (`M1`), OpenAPI `/docs`, `/api/eval/actors`, Orders (`M2`), Gemini-only config.
- **Day 2 (`4433338`, `fc23cd4`, `7a1c3bf`, `242aae5`)**: Payment Webhook (`M6`), Redis GEO Rider Location Store (`M3`), BullMQ Async Dispatch + 30s Cascade + Atomic Accept (`M4`), SSE Live Tracking + Haversine ETA (`M5`).
- **Day 3 (`79d9c0d` + Commit 9)**:
  - `M7` Gemini AI Support (`POST /api/support/ask` grounded tool-calling, `GET /api/support/ops/delays` classifier).
  - **Commit 9 (`Bonus` + Landing Route)**:
    - Env-toggleable Redis-backed `@fastify/rate-limit` (`RATE_LIMIT_ENABLED`, `RATE_LIMIT_MAX`, `RATE_LIMIT_WINDOW_MS`) keyed by JWT `actor.id` (IP fallback), exempting `/`, `/health`, `/docs`, `/api/eval`, and `/api/payments/webhook`, formatted via `AppError` (`429 RATE_LIMIT_EXCEEDED`).
    - Added public `GET /` root landing info route pointing to `/docs` and `/health`.
    - Unit tests (`tests/unit/rate-limit.test.ts`): 33/33 unit tests across 9 files passing + live Redis rate-limit smoke check verified.

## Remaining Work (Day 5 — Testing, Simulator & Deployment)
- `G1`: Integration & parallel dispatch race tests (`Commit 10`)
- `G2`: 200-order / 100-moving-rider simulator script + benchmark verification (`Commit 11`)
- Root `ARCHITECTURE.md` (diagram, data model, trade-offs), expanded `README.md` (setup, test logins, feature status, AI usage log), secret scan & live Docker/Render deployment (`Commit 12`)

---

## Session Handover

1. **What was accomplished**:
   - Completed all build-phase modules (`M1`–`M7`, `/api/eval/actors`, and Bonus env-toggleable Redis rate limiting + root `GET /`).
   - Verified `npm run typecheck`, `npm run lint`, `npm run build`, `npm test` (9 files, 33/33 unit tests), and live Redis rate-limit smoke test (`[404, 404, 429]`, `retry-after: 60`).
2. **What changed**:
   - Updated `src/config/env.ts`, `.env.example`, `src/shared/http/app.ts`, `tests/unit/rate-limit.test.ts`, and `project-context/`.
3. **Current implementation state**:
   - All application features are built and passing unit tests; ready for **Commit 9**, then moving into the final testing/simulator/deployment phase (**Commits 10–12** across remaining days).
4. **Known blockers**:
   - None.
5. **What should happen next**:
   - Commit **Commit 9**.
   - Next (**Commit 10 — `G1`**): Write and run real PostgreSQL + Redis + BullMQ integration & parallel dispatch race tests in `tests/integration/`.
