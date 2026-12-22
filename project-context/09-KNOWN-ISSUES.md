# 09 - Known Issues & Risks

## Current Known Issues
- None (build, lint, unit tests, DB migrations, and live Postgres/Redis smoke checks all pass).

## Tracked Risks & Mitigations
1. **Local host port collisions (`5432`/`6379`)**: Other containers (`taskflow-postgres`, `taskflow-redis`) occupy default ports `5432`/`6379` on this workstation. `docker-compose.yml` now supports `POSTGRES_PORT` and `REDIS_PORT` overrides (`5433`/`6380` in local `.env`).
2. **External LLM availability during evaluation (`M7`)**: If `LLM_API_KEY` is missing or rate-limited during automated evals, `POST /api/support/ask` must fail safely or use deterministic tool-backed formatting without ever fabricating order statuses (Day 4).
3. **Clock skew in payment webhook timestamps (`M6`)**: `X-Signature` replay window (`t=<unix seconds>`) allows `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` (default 300s) while rejecting stale/future timestamps cleanly (Day 2).
