# 11 - Walkthrough Questions & Answers

> **Purpose**: Living interview and evaluation walkthrough log. Every time a feature or module is implemented, this file MUST be updated with:
>
> 1. **What was built & Why** (concrete file/symbol references and design rationale).
> 2. **Walkthrough Questions & Answers** covering edge cases, concurrency, scaling, and trade-offs.

---

## Mandatory Brief Walkthrough Questions (Tracked Across Implementation)

### Q1. How do you prevent double assignment (and over-capacity assignment)?

- **Status**: Implemented in Commit 6 (`src/modules/dispatch/dispatch.service.ts`, `migrations/001_initial_schema.sql`).
- **Answer**:
  - **1. Offer-time concurrency control (`dispatchOrderToNearestRider`)**: Inside a PostgreSQL transaction, the worker locks the order (`FOR UPDATE`), filters nearby online riders using `SELECT ... FROM riders ... AND (r.active_orders + pending_cnt) < r.capacity FOR UPDATE OF r SKIP LOCKED`, and prevents duplicate pending offers with `uq_dispatch_offers_pending_order_rider`.
  - **2. Acceptance-time ACID guard (`acceptDispatchOffer`)**: Runs inside a single database transaction locking the `dispatch_offers` row and `riders` row (`FOR UPDATE`), then executes:
    - `UPDATE orders SET rider_id = $1 ... WHERE id = $2 AND status = 'READY' AND rider_id IS NULL` (returns `409 ORDER_ALREADY_ASSIGNED` if 0 rows affected).
    - `UPDATE riders SET active_orders = active_orders + 1 WHERE id = $1 AND active_orders < capacity` (returns `409 RIDER_CAPACITY_EXCEEDED` if 0 rows affected, plus DB `CHECK (active_orders <= capacity)`).
    - `UPDATE dispatch_offers SET status = 'ACCEPTED' ...` backed by PostgreSQL partial unique index `UNIQUE (order_id) WHERE status = 'ACCEPTED'`, and cancels sibling `PENDING` offers.

### Q2. What happens when a rider accepts after the 30-second timeout?

- **Status**: Implemented in Commit 6 (`src/modules/dispatch/dispatch.service.ts`, `src/modules/dispatch/dispatch.worker.ts`).
- **Answer**:
  - When an offer is created, BullMQ schedules a delayed `offer-timeout` job (`OFFER_TIMEOUT_SECONDS * 1000` ms = 30s). When it fires, `handleOfferTimeout` atomically runs `UPDATE dispatch_offers SET status = 'EXPIRED' WHERE id = $1 AND status = 'PENDING'` and re-enqueues `dispatch-order` if the order is still `READY` and unassigned, cascading to the next nearest eligible rider.
  - If the original rider calls `POST /api/riders/:id/offers/:offerId/accept` after 30s — even in the millisecond before the worker job runs — `acceptDispatchOffer` detects `offer.status === 'EXPIRED'` or `expires_at <= Date.now()`, commits the `'EXPIRED'` status and `DISPATCH_OFFER_EXPIRED` event inside the transaction, and then throws `409 OFFER_EXPIRED` _after_ the transaction commits so the expired state persists without touching `orders` or `riders`.

### Q3. How do rider location writes scale (every 5 seconds)?

- **Status**: Implemented in Commit 5 (`src/modules/riders/riders.location.ts`).
- **Answer**:
  - 5s GPS pings **never write to PostgreSQL**. `POST /api/riders/:id/location` executes a single batched **Redis pipeline** (`recordRiderLocation`):
    - `GEOADD riders:geo <lng> <lat> <riderId>` — O(log N) geospatial index update.
    - `ZADD riders:last_seen <nowMs> <riderId>` — O(log N) activity timestamp used to exclude riders silent `>= 60s`.
    - `HSET rider:pos:<riderId> lat lng updated_at` + `EXPIRE 120s` — O(1) lookup for live SSE ETA updates with automatic TTL cleanup.
  - Nearest-rider lookups (`findNearbyOnlineRiders`) use `GEOSEARCH ... BYRADIUS` followed by a single batch `ZMSCORE riders:last_seen` check, filtering out and lazily pruning any rider silent `>= 60s` (`ZREM` on `riders:geo` + `riders:last_seen`).
  - Keeping GPS writes in Redis eliminates relational row lock contention and disk WAL amplification as rider counts scale.

---

## Feature Implementation Log (Updated After Every Commit)

### Commit 1: Project Initialization & AI Context Engineering

- **What was built**: Modular monolith architecture blueprint, persistent `project-context/` (`00`–`11`), root `AGENTS.md`, TypeScript/Fastify/Vitest/ESLint/Prettier config, `.env.example`, `.gitignore`, `Dockerfile`, and `docker-compose.yml`.
- **Why**: Establishes strict module boundaries, single-process/worker separation, and cross-session AI memory before writing application code, preventing premature coupling or ad-hoc architectural drift.
- **Q: Why use a single repo with two entrypoints (`server.ts` and `worker.ts`) instead of microservices?**
  - **A**: Microservices add network hops, distributed transactions, and deployment friction on a 4-day build. Two entrypoints in one modular monolith satisfy the async queue requirement cleanly while sharing domain types, DB migrations, and Redis configuration.

### Commit 2: Database Schema, Shared Core, Auth/RBAC, OpenAPI `/docs` & `/api/eval/actors`

- **What was built**:
  - `migrations/001_initial_schema.sql` and `scripts/migrate.ts`: PostgreSQL DDL for `users`, `restaurants`, `riders`, `orders`, `idempotency_keys`, `payment_events`, `dispatch_offers` (with partial unique index `uq_dispatch_offers_accepted_order`), and `order_events`.
  - `src/config/env.ts`: Fail-fast Zod environment validation.
  - `src/shared/errors/app-error.ts` & `src/shared/http/app.ts`: `AppError` class, single consistent JSON error envelope across validation/404/domain/500 errors, and OpenAPI Swagger UI at `/docs`.
  - `src/shared/auth/jwt.ts`: JWT signing/verification and Fastify RBAC hooks (`createAuthenticateHook`, `requireRoles`, `assertActorOrAdmin`).
  - `src/modules/eval/`: `POST /api/eval/actors` gated by `ENABLE_EVAL_HOOKS`, inserting actors via batch `UNNEST` in a single transaction.
- **Why**: Establishes database constraints (like `active_orders <= capacity` and `uq_dispatch_offers_accepted_order`) at the schema layer from Day 1, and isolates validation, error formatting, and JWT auth in `src/shared/` so every module reuses them cleanly.
- **Q: Why batch insert eval actors using PostgreSQL `UNNEST` instead of inserting row-by-row in a loop?**
  - **A**: Evaluation tests and the simulator spawn 100+ riders and 200+ customers/restaurants in one request. `UNNEST($1::uuid[], ...)` creates all rows in 1 round-trip per table inside one transaction instead of hundreds of sequential queries.
- **Q: Why put `uq_dispatch_offers_accepted_order` (`UNIQUE (order_id) WHERE status = 'ACCEPTED'`) and `CHECK (active_orders <= capacity)` directly in Postgres?**
  - **A**: Even if application code or Redis ever experiences a race or retry edge case, the database engine itself physically prevents a second accepted offer for the same order or an over-capacity rider from ever committing.

### Commit 3: Orders Module, State Machine & Idempotency (`M2`)

- **What was built**:
  - `src/modules/orders/orders.state-machine.ts`: Declarative transition table (`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`, plus `CANCELLED`), role & ownership guards, payment gate (`ACCEPTED` requires `payment_status === 'SUCCEEDED'`), and rider gate (`PICKED_UP` requires `rider_id !== null`).
  - `src/modules/orders/orders.service.ts`: Idempotent `createOrderIdempotent` using PostgreSQL `pg_advisory_xact_lock(hashtext(actorId:key))` + `idempotency_keys` table; transactional `transitionOrderStatus` using `SELECT ... FOR UPDATE`; automatic `riders.active_orders` decrement on `DELIVERED`/`CANCELLED`; and decoupled `OrderServiceHooks.onOrderReady` callback.
  - `src/modules/orders/orders.routes.ts`: `POST /api/orders`, `GET /api/orders/:id`, `POST /api/orders/:id/status` wired in `src/shared/http/app.ts`.
- **Why**: Guarantees zero duplicate orders on client retries or concurrent identical requests, and prevents illegal status jumps or unpaid orders from entering dispatch.
- **Q: How do you handle two concurrent `POST /api/orders` requests arriving simultaneously with the same `Idempotency-Key`?**
  - **A**: Inside the PostgreSQL transaction, `createOrderIdempotent` acquires `pg_advisory_xact_lock(hashtext(actorId + ':' + key))` before querying `idempotency_keys`. Request B waits milliseconds for Request A to commit, then reads the stored `idempotency_keys` row, verifies the SHA-256 `request_hash` matches (returning `409 IDEMPOTENCY_CONFLICT` if payloads differ), and returns the exact same `201` order JSON without creating a duplicate order.
- **Q: Why use a `onOrderReady` hook in `transitionOrderStatus` instead of running dispatch directly there?**
  - **A**: Keeping `orders` decoupled from `dispatch` preserves modular boundaries and guarantees dispatch is queued asynchronously via BullMQ in `src/worker.ts` rather than inside the HTTP request lifecycle.

### Commit 4: Signed Payment Webhook & Idempotent Order Acceptance (`M6`)

- **What was built**:
  - `src/modules/payments/payments.routes.ts`: Scoped custom JSON content parser inside `/api/payments` preserving exact `rawBody` bytes before JSON parsing.
  - `src/modules/payments/payments.signature.ts`: Parses `X-Signature: t=<unix seconds>,v1=<hex>`, enforces `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` replay window, and compares `HMAC-SHA256(secret, "<t>.<rawBody>")` using `crypto.timingSafeEqual`.
  - `src/modules/payments/payments.service.ts`: Locks the target order row (`FOR UPDATE`), deduplicates via `payment_events (event_id)` (`ON CONFLICT DO NOTHING`), sets `payment_status = 'SUCCEEDED'`, and atomically transitions `PLACED -> ACCEPTED` without regressing orders already past `PLACED`.
- **Why**: Parsing and re-stringifying JSON changes whitespace/key ordering and breaks HMAC signatures. Preserving raw bytes only on the webhook plugin keeps other routes fast while ensuring exact signature verification and protection against forged or replayed webhooks.
- **Q: How do you prevent forged, replayed, and duplicate payment webhooks?**
  - **A**: Three layers: (1) constant-time `timingSafeEqual` over `HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, "<t>.<rawBody>")` rejects any forged or modified payload (`401`); (2) rejecting timestamps outside `±300s` (`WEBHOOK_TIMESTAMP_EXPIRED`) blocks old captured signatures from being replayed; (3) `payment_events.event_id` primary key + `ON CONFLICT DO NOTHING` ensures duplicate deliveries within the window are acknowledged idempotently without double-processing or regressing order status.

### Commit 5: High-Frequency Rider Location Store & 60s Offline Detection (`M3`)

- **What was built**:
  - `src/modules/riders/riders.location.ts`: `recordRiderLocation` (single-roundtrip Redis pipeline), `getRiderLocation`, `pruneOfflineRiders`, and `findNearbyOnlineRiders` (`GEOSEARCH` + batch `ZMSCORE` 60s cutoff + lazy stale pruning).
  - `src/modules/riders/riders.routes.ts`: `POST /api/riders/:id/location` and `GET /api/riders/:id/location` with JWT RBAC (`rider` self-only or `admin`), plus `onRiderLocationUpdated` hook for Day 4 live tracking.
- **Why**: Redis `GEO` + `ZSET` gives sub-millisecond writes for 5s GPS pings and fast radius queries, while batch `ZMSCORE` ensures riders silent `>= 60s` are excluded even before a background sweep removes them.
- **Q: Why use a separate `riders:last_seen` sorted set alongside `riders:geo` instead of per-rider `TTL` keys?**
  - **A**: Redis `GEO` stores all members in a single sorted set (`riders:geo`), so individual geo members cannot have native per-member Redis TTLs. Pairing `riders:geo` with `riders:last_seen` (scored by millisecond timestamp) allows checking 50 geo candidates in one `ZMSCORE` call and range-pruning all stale riders in `O(log N + M)`.

### Commit 6: BullMQ Async Dispatch Worker, 30s Timeout Cascade & Atomic Acceptance (`M4`)

- **What was built**:
  - `src/modules/dispatch/dispatch.queue.ts`: BullMQ `tomato:dispatch` producer (`dispatch-order` and delayed `offer-timeout`).
  - `src/modules/dispatch/dispatch.worker.ts` & `src/worker.ts`: Separate worker process (`concurrency: 10`) + 15s offline rider pruning sweep.
  - `src/modules/dispatch/dispatch.service.ts`: `dispatchOrderToNearestRider`, `handleOfferTimeout`, `getActiveRiderOffers`, and atomic `acceptDispatchOffer`.
  - `src/modules/riders/riders.routes.ts` & `src/server.ts`: Added `GET /api/riders/:id/offers`, `POST /api/riders/:id/offers/:offerId/accept`, and wired `orderHooks.onOrderReady` to enqueue dispatch asynchronously.
- **Why**: Keeps HTTP `POST /api/orders/:id/status` fast and non-blocking, persists 30s offer timers reliably in Redis/BullMQ across restarts, and guarantees zero double assignment or over-capacity under heavy parallel dispatch.
- **Q: Under high burst load (e.g. 300 orders ready at once across 100 riders), why do you reserve capacity against pending offers using `FOR UPDATE OF r SKIP LOCKED` instead of offering all 300 orders to the single nearest rider?**
  - **A**: Offering every parallel order to the exact same nearest rider causes 299 orders to sit idle waiting 30s for timeout cascades. Accounting for `(active_orders + pending_offers) < capacity` with `SKIP LOCKED` spreads concurrent offers immediately across distinct nearby riders without blocking parallel workers.

### Commit 7: SSE Live Tracking & Dynamic ETA (`M5`)

- **What was built**:
  - `src/modules/tracking/tracking.eta.ts`: `haversineDistanceKm` and stage-aware `computeOrderEtaSeconds` (accounting for prep stage, rider-to-restaurant pickup leg, and rider-to-customer drop-off leg).
  - `src/modules/tracking/tracking.service.ts`: `getOrderTrackingSnapshot`, `publishOrderTrackingUpdate`, and `publishTrackingForRiderMovement` pushing JSON frames to Redis Pub/Sub channel `order:track:{orderId}`.
  - `src/modules/tracking/tracking.routes.ts`: `GET /api/orders/:id/track` SSE route with RBAC ownership enforcement, `X-Accel-Buffering: no`, dedicated `redis.duplicate()` subscriber, standard `data: <json>\n\n` framing, 15s heartbeats, and clean teardown on socket close.
- **Why**: Using `redis.duplicate()` per SSE subscriber prevents blocking the shared command connection, `X-Accel-Buffering: no` stops reverse proxies (Render/Nginx) from buffering SSE frames, and standard `data:` framing guarantees compatibility with any `EventSource` or streaming client.
- **Q: How does live rider movement avoid hammering PostgreSQL while still updating customer ETAs?**
  - **A**: Every 5s ping updates Redis first (`GEOADD`/`ZADD`/`HSET`). `publishTrackingForRiderMovement` then runs a single indexed lookup on `orders (rider_id, status)` (`idx_orders_rider_status`); if the rider has no active `READY`/`PICKED_UP` orders, zero tracking events are published, and if they do, updated Haversine ETAs are pipelined straight to `order:track:{orderId}` via Redis Pub/Sub.

### Commit 8: Grounded Gemini AI Support & Ops Delay Classifier (`M7`)

- **What was built**:
  - `src/modules/support/support.classifier.ts`: Deterministic `classifyOrderDelay` inspecting order status, payment status, rider online heartbeat, expired/pending offer counts, and elapsed timestamps.
  - `src/modules/support/support.tools.ts`: Read-only tools (`get_order_status`, `get_dispatch_history`, `get_rider_location_and_eta`, `classify_delay_reason`, `get_latest_customer_order`) enforcing JWT ownership.
  - `src/modules/support/support.service.ts` & `support.routes.ts`: `@google/genai` function-calling loop (`gemini-3.5-flash-lite`) with strict anti-hallucination system prompt, deterministic `grounded-fallback` if external LLM errors, `POST /api/support/ask`, and admin `GET /api/support/ops/delays`.
- **Why**: LLMs must never guess or invent delivery statuses. Binding Gemini to live read-only PostgreSQL/Redis tool calls (plus returning `tool_calls` and structured `delay_reason`) ensures every answer is grounded in real system state, and live testing caught that `gemini-2.5-flash` returned 404 so default model was updated to `gemini-3.5-flash-lite`.
- **Q: How do you guarantee AI support never invents an order status or ETA?**
  - **A**: The LLM has zero direct knowledge of any order until it invokes our read-only tools (`get_order_status`, `get_dispatch_history`, `get_rider_location_and_eta`, `classify_delay_reason`), which verify actor ownership and read live PostgreSQL/Redis state. The endpoint also returns authoritative `status`, `eta_seconds`, `delay_reason`, and `tool_calls` directly from tool outputs, and uses a deterministic grounded fallback if the external API fails.

### Commit 9: Env-Toggleable Redis Rate Limiting (Bonus) & Root Info Route

- **What was built**:
  - `src/config/env.ts` & `.env.example`: Added `RATE_LIMIT_ENABLED` (toggleable boolean), `RATE_LIMIT_MAX` (`300`), and `RATE_LIMIT_WINDOW_MS` (`60000`).
  - `src/shared/http/app.ts`: Registered `@fastify/rate-limit` backed by Redis (`tomato:ratelimit:` namespace) when enabled, keyed by authenticated JWT `actor.id` (falling back to IP), exempting `/`, `/health`, `/docs`, `/api/eval`, and `/api/payments/webhook`, and returning `429 RATE_LIMIT_EXCEEDED` via `AppError`. Also added `GET /` for clean live incognito checks.
- **Why**: Keying by `actor.id` instead of IP prevents 100 simulated riders from sharing a single IP bucket during load benchmarks, while `RATE_LIMIT_ENABLED` provides an instant kill switch for raw stress testing without changing code. Returning `new AppError(...)` from `errorResponseBuilder` is required because `@fastify/rate-limit` throws the builder's return value into Fastify's global error handler.
- **Q: Why won't rate limiting break the 100-rider / 300-order evaluation simulator?**
  - **A**: Every authenticated rider, customer, and restaurant gets its own `actor:{id}` bucket (`300 req/min`, whereas 5s rider GPS pings are only `12 req/min`), `/api/eval` and `/api/payments/webhook` are allow-listed, and `RATE_LIMIT_ENABLED` can also be toggled via `.env`.

### Commit 10: Integration & Dispatch Race Tests (`G1`) + Concurrency Fixes

- **What was built**:
  - `tests/integration/dispatch-races.integration.test.ts`: Real PostgreSQL + Redis + BullMQ integration suite verifying 10-way idempotency races, 10-way same-offer accept races, real BullMQ timeout cascade + `409 OFFER_EXPIRED` late accept, 60s offline exclusion, and 15 parallel `READY` orders across 10 riders.
  - `src/modules/dispatch/dispatch.queue.ts` & `dispatch.service.ts`: Fixed BullMQ `jobId` format (`offer-timeout_${offerId}`) and changed candidate locking to `LIMIT 1 FOR UPDATE OF r SKIP LOCKED` over `UNNEST($1::uuid[]) WITH ORDINALITY`.
- **Why**: Unit tests mock DB/Redis and couldn't expose BullMQ's disallowed colon in `jobId` or multi-row lock starvation under parallel workers.
- **Q: What lock contention bug happened when locking all candidate riders with `FOR UPDATE OF r SKIP LOCKED` without `LIMIT 1`, and how was it fixed?**
  - **A**: Locking the entire result set of 10–50 nearby riders caused Worker 1 to hold row locks on _all_ riders even though it only needed 1, making Workers 2–10 skip every rider and transiently fail with `NO_ELIGIBLE_RIDER_CAPACITY`. Switching to `UNNEST($1::uuid[]) WITH ORDINALITY` + `ORDER BY (r.id = ANY($2::uuid[])) ASC, cand.dist_rank ASC LIMIT 1 FOR UPDATE OF r SKIP LOCKED` locks only a single selected rider row per transaction so all parallel workers assign concurrently in ~1.4s.

### Commit 11: Load Simulator (`G2`) & 300-Order / 100-Rider Benchmark

- **What was built**:
  - `scripts/simulate.ts` (`npm run sim`): Seeds 100 riders (`capacity=2`), restaurants, and customers via `POST /api/eval/actors`, streams continuous moving-rider GPS updates, executes full order placement + HMAC payment webhook + `READY` + dispatch offer accept + `PICKED_UP` -> `DELIVERED` across 200–300 concurrent orders, and asserts zero double assignments or capacity violations against PostgreSQL.
- **Why**: Proves end-to-end throughput and invariant safety under realistic burst load with live HTTP, PostgreSQL, Redis GEO, BullMQ, SSE Pub/Sub, and active rate limiting (`RATE_LIMIT_ENABLED=true`).
- **Q: What were the observed benchmark numbers for 100 riders and 300 orders?**
  - **A**: `300 / 300` orders delivered in `4,984 ms` (`60.19 orders/sec`, well inside the 2-minute target) with `0` double assignments, `0` capacity violations, and `0` rate-limit errors.

### Commit 12: Production Deployment Hardening & Submission Documentation

- **What was built**:
  - `src/shared/db/migrate.ts` & `src/server.ts`: Extracted production-safe migration runner (`AUTO_MIGRATE=true`) and optional embedded BullMQ worker (`ENABLE_EMBEDDED_WORKER=true`) so the exact same Docker image runs either as separate API + Worker containers (`docker-compose.yml`) or a single Render Web Service.
  - `ARCHITECTURE.md` & `README.md`: Added Mermaid system diagram, data model, trade-offs, test actor curl instructions, feature status table, exact tool/SSE documentation, and AI usage log.
- **Why**: Avoids requiring `tsx` devDependencies in production containers when migrating and ensures evaluators can inspect architecture, test credentials, and `/docs` immediately in an incognito window.
- **Q: How does the system run cleanly on both multi-container Docker Compose and single-service PaaS hosts like Render?**
  - **A**: By default (`ENABLE_EMBEDDED_WORKER=false`), `dist/server.js` only enqueues BullMQ jobs while `dist/worker.js` consumes them separately. Setting `ENABLE_EMBEDDED_WORKER=true` and `AUTO_MIGRATE=true` lets one container apply SQL migrations on boot and run both HTTP/SSE and the BullMQ dispatch worker while still communicating strictly through the Redis queue (never inside HTTP handlers).

### Post-Review Hardening: Dispatch Recovery, EXPIRED Persistence & SSE Privacy

- **What was built**:
  - `src/modules/dispatch/dispatch.service.ts` & `dispatch.worker.ts`: Added `sweepUnassignedReadyOrders` (15s worker sweep) + capped exponential backoff, and fixed `acceptDispatchOffer` to commit `EXPIRED` + `DISPATCH_OFFER_EXPIRED` before throwing `409 OFFER_EXPIRED`.
  - `src/modules/tracking/tracking.service.ts` & `tracking.routes.ts`: Redacted `rider_location` after `DELIVERED`/`CANCELLED`, subscribed to Redis Pub/Sub _before_ snapshot read (buffering mid-read messages), and supported optional `?token=` query auth for `EventSource`.
  - `docker-compose.yml`, `src/modules/support/support.service.ts`, `scripts/simulate.ts`, `tsconfig.typecheck.json`: Enabled `AUTO_MIGRATE=true` on `api` container, changed `/ops/delays` to `ORDER BY created_at ASC`, guarded simulator `TRUNCATE`, and expanded `typecheck` across `src/`, `tests/`, and `scripts/`.
- **Why**: Fixes real edge-case bugs identified during code review (rollback undoing late-accept `EXPIRED` writes, burst retry exhaustion stranding orders, post-delivery rider GPS exposure, and SSE snapshot race).
- **Q: Why commit the `EXPIRED` status before throwing `409 OFFER_EXPIRED` in `acceptDispatchOffer`?**
  - **A**: Throwing inside `withTransaction` issues a PostgreSQL `ROLLBACK`, which previously wiped out the `UPDATE dispatch_offers SET status = 'EXPIRED'`. Returning `{ outcome: 'EXPIRED' }` so `withTransaction` commits first — and throwing `AppError(409, 'OFFER_EXPIRED')` right after — preserves row locking during the update while persisting `EXPIRED` and `DISPATCH_OFFER_EXPIRED` atomically.

### P0 + P1 + Login Hardening: Reliability, Scaling, Money Validation & Auth

- **What was built**:
  - `src/modules/auth/*`, `migrations/002_auth_credentials.sql`, `src/shared/auth/password.ts`, `scripts/seed.ts`: Added `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me` with `scryptSync` + `timingSafeEqual` and demo user seeding (`admin@tomato.local`, etc.).
  - `src/modules/dispatch/*` & `src/modules/riders/riders.location.ts`: Removed the 50-rider `GEOSEARCH` cap (`limit: 2000`), upgraded the 5s sweeper to expire overdue `PENDING` offers and recover orphaned `READY` orders, used PostgreSQL `NOW()` for expiry comparison, and caught enqueue errors on `READY` cleanly.
  - `src/modules/payments/payments.service.ts` & `src/modules/orders/orders.state-machine.ts`: Added `PAYMENT_AMOUNT_MISMATCH` (`400`) check and idempotent restaurant `ACCEPTED` (`200`) after payment webhook.
  - `src/modules/tracking/*` & `src/modules/support/support.service.ts`: Built shared `TrackingHub` single-subscriber SSE multiplexer, added `rider:idle:{id}` caching to skip Postgres on idle 5s GPS pings, and added an 8s Gemini timeout + status-contradiction guard.
- **Why**: Closed every real reliability and scale gap exposed by load/capacity audits (60-rider cutoff, 5s delivery saturation, underpayment, post-webhook `ACCEPTED`, idle ping DB hits, per-viewer SSE sockets, and missing admin login).
- **Q: How does SSE tracking scale without opening one Redis connection per customer?**
  - **A**: `createTrackingHub` maintains a single shared `redis.duplicate()` subscriber per API server instance with reference-counted channel listeners (`Map<channel, Set<listener>>`), subscribing on the first viewer for an order and unsubscribing when the last viewer disconnects.

### Peak Performance & Exact-Capacity Dispatch (`100+ orders/sec` Within M1–M7 & ACID)

- **What was built**:
  - `migrations/003_perf_indexes.sql`–`006_exact_capacity_offer.sql`: Partial indexes for pending/unassigned queries plus single-round-trip PL/pgSQL functions (`fast_create_order_idempotent`, `fast_dispatch_offer`, `fast_accept_dispatch_offer`) and single-CTE webhook/status transitions (`payments.service.ts`, `orders.service.ts`).
  - `riders.location.ts`, `tracking.service.ts`, `dispatch.service.ts`, `riders.routes.ts`: Single Redis Lua geo+online prune, `rider:active_orders:{id}` + `rider:offers:{id}` caches, bounded JWT cache + actor reuse (`jwt.ts`, `app.ts`), `enableAutoPipelining` + safe `lazyConnect`/`enableReadyCheck: false` subscriber initialization in `createTrackingHub`, additive `GET /api/riders/:id/offers/stream` SSE push endpoint, and `src/cluster.ts` (`start:cluster`).
- **Why**: Slashed end-to-end 300-order / 100-rider time from `4,525 ms` (`66.3 orders/sec`) to `2,963 ms` (`101.25 orders/sec` polling, `offerAccept p95: 94.7 ms`, `0` wasted retries) and `12,690 ms` (`23.64 orders/sec`, down from `18.45s`) under 5s delivery saturation while keeping all M1–M7 ACID invariants intact.
- **Q: Why did some concurrent offers initially hit `409 RIDER_CAPACITY_EXCEEDED` despite `FOR UPDATE OF r SKIP LOCKED`, and how was it eliminated?**
  - **A**: Under `READ COMMITTED`, `INSERT INTO dispatch_offers` does not modify the `riders` row, so a candidate selected via a statement-start `pending_counts` CTE + `FOR UPDATE OF r SKIP LOCKED` could still pass `active_orders + stale_pending < capacity`. Adding a post-lock live `COUNT(*)` query inside `fast_dispatch_offer` (after `r` is exclusively locked) forces a fresh snapshot before inserting an offer and skips to the next rider if full — eliminating wasted over-offers (`offerAccept.count = 300` exact).

### Competition-Readiness Audit Remediation, Batching Bonus & CI

- **What was built**:
  - `src/modules/dispatch/dispatch.service.ts`, `dispatch.queue.ts` & `dispatch.worker.ts`: Removed delayed BullMQ retry chaining in favor of single-event `recordNoRiderAvailable` (`WHERE NOT EXISTS`), BullMQ `jobId` deduplication (`dispatch_${orderId}`), `{ removeOnComplete: true, removeOnFail: true }`, `rediss://` TLS SNI support (`parseRedisConnection`), `DISPATCH_SWEEP_MS=2000`, and `releaseOfflinePrePickupOrders` (including cancelling prior `ACCEPTED` offers on `dispatch_offers` before re-dispatching).
  - `migrations/007_batching_and_offline_idx.sql`, `008_accept_lock_order.sql` & `009_batching_distance_cap.sql` (plus removing duplicate `005`): Added `idx_orders_restaurant_batching`, `idx_orders_ready_assigned`, and `idx_order_events_order_type`, updated `fast_dispatch_offer` to prioritize riders already assigned to an `ACCEPTED` or `READY` order at the same `restaurant_id` **only within `1.0 km`**, and updated `fast_accept_dispatch_offer` to lock `orders` first before `dispatch_offers`. Also updated `releaseOfflinePrePickupOrders` to publish a `status` tracking SSE event (`rider_id: null`) and updated `sweepUnassignedReadyOrders` to process unattempted orders first (`LIMIT 1000`).
  - `src/modules/tracking/tracking.service.ts` & `riders.location.ts`: Guarded Redis `rider:idle:{id}` / `rider:active_orders:{id}` writes with a Lua CAS check on `rider:cache_ver:{id}` bumped during `invalidateRiderTrackingCache`.
  - `src/config/env.ts`, `src/modules/auth/auth.service.ts`, `src/modules/support/support.service.ts` & `src/shared/logger/logger.ts`: Removed the hardcoded `PAYMENT_WEBHOOK_SECRET` default, isolated `ADMIN_SEED_PASSWORD` from public `DEMO_USER_PASSWORD`, enforced `modelToolCalls > 0` before accepting Gemini text output, added `redactRequestUrl` Pino `req` serializer masking `?token=` query credentials, and added `.github/workflows/ci.yml`.
  - `src/shared/http/app.ts`, `Caddyfile`, `docker-compose.prod.yml`: Added `trustProxy: true` to Fastify behind internal Caddy TLS reverse proxy so unauthenticated/query-token IP rate limiting tracks client `X-Forwarded-For` IPs independently while keeping port `3000`, Postgres, and Redis private inside Docker.
- **Why**: Eliminates `40P01` accept-vs-cancel deadlocks, prevents `500` unique-index failures on second-rider acceptance after pre-pickup offline release, closes the stale-ping tracking window on accept, removes public webhook/admin credential defaults, eliminates BullMQ delayed-job pile-up, isolates reverse-proxy client IP buckets cleanly, rewards `<= 1.0 km` same-restaurant batching without bypassing nearer riders, prevents JWT leakage in SSE logs, and enforces grounded tool execution.
- **Q: Why did `accept` vs `cancel` deadlock under race load and how does `008_accept_lock_order.sql` prevent it?**
  - **A**: `transitionOrderStatus` (`CANCELLED`) locks `orders` first and then updates `dispatch_offers`, whereas `fast_accept_dispatch_offer` previously locked `dispatch_offers` first and `orders` second (ABBA lock inversion). Locking `orders` first at the start of `fast_accept_dispatch_offer` guarantees unified `orders -> ...` lock ordering across cancellation, dispatch, and acceptance.
- **Q: How are pre-pickup offline riders recovered without failing second-rider acceptance or corrupting orders in transit?**
  - **A**: `releaseOfflinePrePickupOrders` targets `orders WHERE status = 'READY' AND rider_id IS NOT NULL AND assigned_at <= NOW() - make_interval(secs => $1::int)` whose rider's Redis `riders:last_seen` ping is missing or stale. Inside one transaction it clears `orders.rider_id`, decrements `riders.active_orders`, cancels the prior `ACCEPTED` offer (`UPDATE dispatch_offers SET status = 'CANCELLED' ...`) so `uq_dispatch_offers_accepted_order` allows a new rider to accept with `200`, logs `RIDER_OFFLINE_REASSIGNED`, and re-enqueues dispatch — leaving `PICKED_UP` in-transit orders untouched.
- **Q: How does same-restaurant batching work cleanly under concurrent dispatch without skipping nearer riders?**
  - **A**: Inside `fast_dispatch_offer` (`009_batching_distance_cap.sql`), candidates within `DISPATCH_RADIUS_KM` are ordered by `(br.rider_id IS NULL OR cand.distance_km > 1.0) ASC, cand.dist_rank ASC`, where `br` matches riders already holding an `ACCEPTED` or `READY` order at the same `restaurant_id`. Only batched riders **within `1.0 km`** take priority; beyond `1.0 km`, strict nearest-distance ordering wins, and all offers enforce `r.active_orders < r.capacity`, `LIMIT 1 FOR UPDATE OF r SKIP LOCKED`, and post-lock live capacity re-check.
- **Q: How do you prevent a concurrent GPS ping from marking a newly assigned rider idle for 30 seconds?**
  - **A**: `invalidateRiderTrackingCache` atomically deletes `rider:idle:{id}` / `rider:active_orders:{id}` and increments `rider:cache_ver:{id}`. `publishTrackingForRiderMovement` captures the version before querying PostgreSQL and writes `rider:idle:{id}` or `rider:active_orders:{id}` via Lua CAS only if `rider:cache_ver:{id}` is still unchanged.
