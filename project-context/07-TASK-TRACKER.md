# 07 - Task Tracker

> **Workflow**: Commit-by-commit development across **Days 1–4 (Build)** and **Day 5 (Testing, Simulator & Deployment)**.

## Day 1 — Foundation, Auth, Eval & Core Skeleton
- [x] **Commit 1 (Init)**: Architecture, `project-context/`, `AGENTS.md`, foundational TS/Docker/lint/test config
- [x] **Commit 2**: Install deps, PostgreSQL schema migrations, env/logger/errors, Fastify app + `/docs`, JWT auth/RBAC (`M1`), and `POST /api/eval/actors`

## Day 2 — Orders, Idempotency & Payment Webhook
- [x] **Commit 3**: Orders module (`POST /api/orders` with `Idempotency-Key`, `GET /api/orders/:id`, `POST /api/orders/:id/status`, strict state machine `M2`)
- [ ] **Commit 4**: Payment webhook (`POST /api/payments/webhook` raw-body HMAC `X-Signature`, replay check, idempotent ledger, payment-gated `PLACED -> ACCEPTED` `M6`)

## Day 3 — Rider Locations & Race-Safe Async Dispatch
- [ ] **Commit 5**: Rider location ingestion (`POST /api/riders/:id/location` with Redis GEO + 60s `last_seen` offline detection `M3`)
- [ ] **Commit 6**: Async dispatch worker (BullMQ `src/worker.ts`), nearest-rider radius search, 30s timeout cascade, `GET /api/riders/:id/offers`, atomic `POST /api/riders/:id/offers/:offerId/accept` (`M4`)

## Day 4 — Live Tracking, AI Support & Rate Limiting
- [ ] **Commit 7**: Live tracking (`GET /api/orders/:id/track` SSE + Redis Pub/Sub + Haversine dynamic ETA `M5`)
- [ ] **Commit 8**: AI Support (`POST /api/support/ask` grounded tool-calling + ops delay-reason classification `M7`)
- [ ] **Commit 9**: Redis-backed API rate limiting (Bonus) + Day 4 build freeze verification

## Day 5 — Testing, Simulator & Deployment
- [ ] **Commit 10**: Integration & parallel dispatch race tests (`G1`)
- [ ] **Commit 11**: Load simulator script (`200+ orders, 100 moving riders` `G2`) + benchmark verification (`100 riders, 300 orders in 2 min`)
- [ ] **Commit 12**: Docker/Render production hardening, live deployment verification, final OpenAPI & `11-WALKTHROUGH-QA.md` review
