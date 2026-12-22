# 10 - Next Steps

## Immediate Next Steps
1. **Commit 1**: Review and commit the project initialization (`AGENTS.md`, `project-context/*`, tooling, Docker configs).
2. **Bootstrap Runtime**: Run `npm install` and verify `docker compose up -d postgres redis` succeeds locally.
3. **Begin Day 1 Build (Commit 2)**:
   - Write PostgreSQL SQL migrations (`users`, `restaurants`, `riders`, `orders`, `idempotency_keys`, `payment_events`, `dispatch_offers`, `order_events`).
   - Implement `src/config/env.ts`, `src/shared/errors/`, `src/shared/logger/`, `src/shared/db/`, `src/shared/redis/`, `src/shared/auth/`.
   - Bootstrap Fastify (`src/shared/http/app.ts`, `src/server.ts`) with `/health` and OpenAPI `/docs`.
   - Implement `POST /api/eval/actors` (env-gated) and verify JWT role enforcement (`M1`).
   - Update `project-context/06-DEVELOPMENT-STATUS.md`, `07-TASK-TRACKER.md`, and `11-WALKTHROUGH-QA.md` before Commit 2.
