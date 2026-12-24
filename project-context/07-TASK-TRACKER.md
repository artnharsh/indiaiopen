# 07 - Task Tracker

> **Workflow**: Commit-by-commit development across **Days 1–4 (Build)** and **Day 5 (Testing, Simulator & Deployment)**.

## Day 1 — Foundation, Auth, Eval, Orders & Live DB Verification
- [x] **Commit 1 (`3415161`)**: Architecture, `project-context/`, `AGENTS.md`, foundational TS/Docker/lint/test config
- [x] **Commit 2 (`6e28864`)**: Install deps, PostgreSQL schema migrations, env/logger/errors, Fastify + `/docs`, JWT auth/RBAC (`M1`), and `POST /api/eval/actors`
- [x] **Commit 3 (`3be20e1`)**: Orders module (`POST /api/orders` with `Idempotency-Key`, `GET /api/orders/:id`, `POST /api/orders/:id/status`, strict state machine `M2`)
- [x] **Day 1 Live Verification**: Configurable `docker-compose.yml` host ports, `npm run migrate`, and live Postgres/Redis smoke test

## Day 2 — Payment Webhook & Rider Location Store
- [x] **Commit 4**: Payment webhook (`POST /api/payments/webhook` raw-body HMAC `X-Signature`, replay check, idempotent ledger, payment-gated `PLACED -> ACCEPTED` `M6`)
- [x] **Commit 5**: Rider location ingestion (`POST /api/riders/:id/location` with Redis GEO + 60s `last_seen` offline detection `M3`)

## Day 3 — Async Dispatch Worker & Race-Safe Acceptance
- [x] **Commit 6**: Async dispatch worker (BullMQ `src/worker.ts`), nearest-rider radius search, 30s timeout cascade, `GET /api/riders/:id/offers`, atomic `POST /api/riders/:id/offers/:offerId/accept` (`M4`)

## Day 4 — Live Tracking, AI Support & Rate Limiting
- [x] **Commit 7**: Live tracking (`GET /api/orders/:id/track` SSE + Redis Pub/Sub + Haversine dynamic ETA `M5`)
- [x] **Commit 8**: AI Support (`POST /api/support/ask` grounded tool-calling + ops delay-reason classification `M7`)
- [x] **Commit 9**: Toggleable Redis-backed API rate limiting (`RATE_LIMIT_ENABLED`, Bonus) + Day 4 build freeze verification

## Day 5 — Testing, Simulator & Deployment
- [x] **Commit 10**: Integration & parallel dispatch race tests (`G1`)
- [ ] **Commit 11**: Load simulator script (`200+ orders, 100 moving riders` `G2`) + benchmark verification (`100 riders, 300 orders in 2 min`)
- [ ] **Commit 12**: Docker/Render production hardening, live deployment verification, final OpenAPI & `11-WALKTHROUGH-QA.md` review
