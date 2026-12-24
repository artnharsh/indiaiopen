# 10 - Next Steps

## Immediate Next Steps
1. **Commit 8**: Commit `M7` Gemini AI Support (`POST /api/support/ask`, grounded tools, delay classifier), unit tests, and updated `project-context/` docs.
2. **Next — Commit 9 (Env-Toggleable Bonus Rate Limiting)**:
   - Add `RATE_LIMIT_ENABLED`, `RATE_LIMIT_MAX`, and `RATE_LIMIT_WINDOW_MS` to `src/config/env.ts` and `.env.example`.
   - Register `@fastify/rate-limit` backed by Redis in `src/shared/http/app.ts` when `RATE_LIMIT_ENABLED=true`, formatted with `AppError` / consistent error envelope and `Retry-After` headers.
   - Add unit tests verifying both enabled (`429`) and toggled-off (`false`) behavior, plus root `GET /` landing info pointing to `/docs` & `/health`.
3. **Final Phase (Day 5 — Commits 10–12)**:
   - **Commit 10 (`G1`)**: Real concurrent Postgres/Redis/BullMQ integration tests (dispatch races, late accept, webhook replay).
   - **Commit 11 (`G2`)**: 200+ orders & 100 moving riders simulator script + benchmark verification.
   - **Commit 12**: Root `ARCHITECTURE.md` (diagram, data model, trade-offs), expanded `README.md` (setup, test logins, feature status, AI usage log), secret history scan, and live Docker/Render deployment.
