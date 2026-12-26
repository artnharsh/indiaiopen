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
- [x] **Commit 11**: Load simulator script (`200+ orders, 100 moving riders` `G2`) + benchmark verification (`100 riders, 300 orders in 2 min`)
- [x] **Commit 12**: Docker/Render production hardening, live deployment verification, final OpenAPI & `11-WALKTHROUGH-QA.md` review

## Post-Submission Hardening — Audit Remediation (`P0 + P1 + Auth Login`)

- [x] **P0 Dispatch & Recovery**: Remove 50-rider `GEOSEARCH` cutoff (`limit: 2000`), upgrade 5s sweeper to expire overdue `PENDING` offers and recover orphaned `READY` orders, commit `EXPIRED` before throwing `409 OFFER_EXPIRED`, fail-safe `onOrderReady` enqueue catch, PostgreSQL `NOW()` expiry check
- [x] **P0 Money & Order State**: Enforce `payment.succeeded` `amount` matching `order.total` (`400 PAYMENT_AMOUNT_MISMATCH`), allow idempotent restaurant `ACCEPTED` (`200`) after payment, raise `RATE_LIMIT_MAX` default to `3000`
- [x] **P1 Auth Login & Seeds**: `migrations/002_auth_credentials.sql`, `scryptSync` password hashing, `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me`, `scripts/seed.ts` + `SEED_DEMO_USERS`
- [x] **P1 Tracking, Support & Migrations**: Shared `TrackingHub` single-subscriber SSE multiplexer, `rider:idle:{id}` GPS skip-DB cache, post-delivery GPS redaction, `?token=` SSE auth, 8s Gemini timeout + status-contradiction guard, `pg_advisory_lock` + `worker.ts` `AUTO_MIGRATE`
- [x] **Peak Performance Optimization (`100+ orders/sec`)**: Partial indexes (`003`), PL/pgSQL single-RTT functions & post-lock capacity check (`004`–`006`), single-CTE webhooks/status transitions, Redis Lua geo + offer/active-order caches, JWT cache, `enableAutoPipelining` + `TrackingHub` Pub/Sub init fix, `GET /api/riders/:id/offers/stream`, `src/cluster.ts`
- [x] **Final Audit Remediation & Same-Restaurant Batching**: Single-event `recordNoRiderAvailable` + `DISPATCH_SWEEP_MS=2000` (unattempted-first `LIMIT 1000`) eliminating BullMQ retry pile-up, `rediss://` TLS SNI, `releaseOfflinePrePickupOrders` (cancels prior `ACCEPTED` offer + publishes cleared-rider SSE status update), `008_accept_lock_order.sql` (`orders`-first lock order eliminating accept/cancel deadlocks), removed duplicate `005`, `rider:cache_ver` idle-cache race guard, mandatory `PAYMENT_WEBHOOK_SECRET`, separate `ADMIN_SEED_PASSWORD`, `<= 1.0 km` same-restaurant batching (`007`, `009_batching_distance_cap.sql`), `modelToolCalls > 0` LLM guard + scoped prompt, `?token=` Pino log redaction, `.github/workflows/ci.yml`, `54/54` unit + `12/12` integration + `300/300` simulator verified + `trustProxy: true` (`docker-compose.prod.yml` / `Caddyfile`)
- [x] **Live Deployment & Remote Benchmark**: Deployed Caddy + Docker production stack at `https://tomatolive.duckdns.org`, verified `/health` over HTTPS (`HTTP/2 200`), ran external `300`-order 40s-wave simulator (`88,914 ms`, `0` failures, `0` rate-limit hits), and documented live links + benchmark tables in `README.md`
- [ ] **Push Final README & Context Checkpoint**: Commit `README.md` and `project-context/` (`06`, `07`, `10`) updates and push to `origin/main`
