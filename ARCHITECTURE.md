# Tomato Live — Architecture

## 1. System Architecture Diagram

```mermaid
flowchart LR
  Clients["Customers / Restaurants / Riders / Eval Harness"] -->|HTTP + JWT| API["Fastify API & SSE Gateway (src/server.ts)"]
  Payment["Mock Payment Provider"] -->|POST /api/payments/webhook (HMAC-SHA256)| API

  API -->|Orders / Idempotency / Offers / Ledger| PG[("PostgreSQL")]
  API -->|5s GPS Pings: GEOADD + ZADD last_seen| Redis[("Redis")]
  API -->|Enqueue READY order| Queue["BullMQ Queue (tomato-dispatch)"]
  API -->|Subscribe order:track:{id} & offers stream| PubSub["Redis Pub/Sub"]
  API -->|SSE stream| Clients

  Queue --> Worker["Async Dispatch Worker (src/worker.ts / src/cluster.ts)"]
  Worker -->|Lua GEOSEARCH + 60s filter| Redis
  Worker -->|fast_dispatch_offer / 2s sweeper| PG
  Worker -->|30s Delayed offer-timeout| Queue

  API -->|POST /api/support/ask| Support["AI Support Module"]
  Support -->|Read-Only Grounded Tools| PG
  Support -->|Rider Location & ETA| Redis
  Support -->|Tool Calling| Gemini["Google Gemini API (@google/genai)"]
```

## 2. Module & Process Boundaries

- **Modular Monolith with Decoupled Worker (`src/server.ts`, `src/worker.ts` & multi-core `src/cluster.ts`)**:
  - `src/modules/auth/` — Password credentials (`crypto.scryptSync` + `timingSafeEqual`), `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me`, and `SEED_DEMO_USERS` bootstrapping (`scripts/seed.ts`).
  - `src/modules/eval/` — Env-gated (`ENABLE_EVAL_HOOKS`) batch actor seeding for `riders`, `restaurants`, and `customers` (plus Redis idle pre-seeding).
  - `src/modules/orders/` — Idempotent order creation (`Idempotency-Key` + `fast_create_order_idempotent` PL/pgSQL proc with `pg_advisory_xact_lock`), strict state machine (`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED` / `CANCELLED` + idempotent post-payment `ACCEPTED`), and `onOrderReady` fail-safe queue hook.
  - `src/modules/payments/` — Raw-body JSON parser, constant-time HMAC-SHA256 `X-Signature` verification, replay timestamp window, `order.total` amount verification (`±0.01`), idempotent `payment_events` ledger, and single-CTE atomic `PLACED -> ACCEPTED` transition.
  - `src/modules/riders/` — High-frequency 5s GPS ingestion via Redis pipeline (`GEOADD`, `ZADD riders:last_seen`, `HSET`) + `0`-PG-read idle/active caches, 60s offline exclusion & pruning, cached `GET /offers`, additive `GET /offers/stream` SSE push, and atomic `fast_accept_dispatch_offer`.
  - `src/modules/dispatch/` — BullMQ queue producer/worker (`tomato-dispatch`, `jobId` deduplication, `rediss://` TLS SNI support), Lua geo-online search (`limit: 2000`), single-RTT `fast_dispatch_offer` PL/pgSQL slot reservation with post-lock live capacity re-check + `<= 1.0 km` same-restaurant batching priority (`009_batching_distance_cap.sql`), `008_accept_lock_order.sql` (`orders`-first lock ordering in `fast_accept_dispatch_offer`), 30s delayed `offer-timeout` cascade, and a 2-second sweeper (`DISPATCH_SWEEP_MS=2000`, `LIMIT 1000` unattempted-first) for overdue offer expiry, orphaned `READY` recovery without retry pile-up, and `releaseOfflinePrePickupOrders` (which cancels prior `ACCEPTED` offers, publishes an SSE `status` update clearing `rider_id`, and re-dispatches).
  - `src/modules/tracking/` — Haversine stage-aware ETA computation, post-delivery rider GPS redaction, shared `createTrackingHub` Redis Pub/Sub multiplexer (subscribes before snapshot read to avoid gaps), version-guarded Redis idle/active tracking cache (`rider:cache_ver:{id}`), and `GET /api/orders/:id/track` SSE stream (`Bearer` or `?token=`).
  - `src/modules/support/` — `@google/genai` tool-calling orchestrator with `LLM_TIMEOUT_MS` timeout, `modelToolCalls > 0` check, explicit status-phrase guard (`status is X` / `currently X` / `state is X`), deterministic tool-grounded fallback, read-only DB/Redis tools, and deterministic ops delay-reason classifier (`GET /api/support/ops/delays`).
  - `src/shared/` — Environment config (required `PAYMENT_WEBHOOK_SECRET`, separate optional `ADMIN_SEED_PASSWORD`), `AppError` JSON envelope, Pino logger (`redactRequestUrl` masking `?token=`), advisory-locked PostgreSQL migrations (`001`–`004`, `006`–`009`), bounded verified-JWT cache, Redis client (`enableAutoPipelining`), and Fastify app factory + toggleable rate limiting.

## 3. Data Model

### PostgreSQL (`migrations/001`–`004`, `006`–`009`)

- Schema migrations: `001_initial_schema.sql` (base tables & partial unique indexes), `002_auth_credentials.sql` (`users.password_hash`), `003_perf_indexes.sql` (partial indexes for pending offers & unassigned `READY` orders), `004_fast_hotpaths.sql` + `006_exact_capacity_offer.sql` (PL/pgSQL single-RTT procedures `fast_create_order_idempotent`, `fast_dispatch_offer`, `fast_accept_dispatch_offer`), `007_batching_and_offline_idx.sql` (`idx_orders_restaurant_batching`, `idx_orders_ready_assigned`), `008_accept_lock_order.sql` (`orders`-first row locking in `fast_accept_dispatch_offer`), and `009_batching_distance_cap.sql` (`idx_order_events_order_type` + `<= 1.0 km` distance cap on same-restaurant batching priority in `fast_dispatch_offer`).

- `users`: `id (UUID PK)`, `role (customer|restaurant|rider|admin)`, `name`, `email`
- `restaurants`: `id (PK/FK -> users)`, `lat`, `lng`
- `riders`: `id (PK/FK -> users)`, `capacity (> 0)`, `active_orders (0..capacity)`, `is_online`, `last_seen_at`
- `orders`: `id`, `customer_id`, `restaurant_id`, `rider_id`, `status`, `payment_status`, `total`, `delivery_lat`, `delivery_lng`, `items (JSONB)`, lifecycle timestamps (`ready_at`, `assigned_at`, `picked_up_at`, `delivered_at`, `cancelled_at`)
- `idempotency_keys`: `PK (actor_id, key)`, `request_hash`, `order_id`, `response_status`, `response_body`
- `payment_events`: `event_id (PK)`, `order_id`, `event_type`, `amount`, `signature_timestamp`
- `dispatch_offers`: `id`, `order_id`, `rider_id`, `status`, `attempt_number`, `expires_at`, partial unique index `UNIQUE (order_id) WHERE status = 'ACCEPTED'`, partial unique index `UNIQUE (order_id, rider_id) WHERE status = 'PENDING'`
- `order_events`: Audit timeline (`ORDER_PLACED`, `PAYMENT_SUCCEEDED`, `DISPATCH_OFFERED`, `DISPATCH_OFFER_EXPIRED`, `DISPATCH_NO_RIDER_AVAILABLE`, `RIDER_ASSIGNED`, etc.)

### Redis

- `riders:geo` (`GEO`) — Active rider coordinates (`GEOADD` / Lua `GEOSEARCH`)
- `riders:last_seen` (`ZSET`) — Millisecond ping timestamps for 60s offline exclusion & pruning
- `rider:pos:{riderId}` (`HASH`, TTL `120s`) — Fast O(1) coordinate lookup for SSE ETA updates
- `rider:idle:{riderId}`, `rider:active_orders:{riderId}`, and `rider:cache_ver:{riderId}` — Version-guarded rider state caches eliminating Postgres reads on 5s GPS pings without stale overwrites across concurrent order acceptance.
- `rider:offers:{riderId}` (`HASH`) & `rider:offers_synced:{riderId}` — Cached active pending offers for `0`-DB `GET /offers` reads
- `order:track:{orderId}` & `riderOffersStreamChannel` (`Pub/Sub`) — Real-time customer tracking (`snapshot`, `status`, `location` + ETA) and additive rider offer SSE notifications
- `tomato-dispatch` (`BullMQ`) — Async `dispatch-order` (`jobId` deduplicated), 30s delayed `offer-timeout`, and `rediss://` TLS SNI support
- `tomato:ratelimit:*` — Per-actor rate-limiting counters when `RATE_LIMIT_ENABLED=true`

## 4. Key Trade-Offs & Concurrency Guarantees

1. **PostgreSQL (`pg`) PL/pgSQL & Unified Lock Ordering**: Single-round-trip PL/pgSQL functions (`fast_create_order_idempotent`, `fast_dispatch_offer`, `fast_accept_dispatch_offer`), partial unique indexes (`UNIQUE (order_id) WHERE status = 'ACCEPTED'`), `orders`-first row locking in `fast_accept_dispatch_offer` (`008_accept_lock_order.sql`) matching `transitionOrderStatus`, and `LIMIT 1 FOR UPDATE OF r SKIP LOCKED` with post-lock live capacity re-verification prevent deadlocks, double assignment, and over-capacity under parallel bursts.
2. **Redis GEO + Lua + Version-Guarded Caches vs Relational GPS Writes**: Writing 5s rider GPS pings only to Redis (`O(log N)`) plus checking `rider:idle:{id}` / `rider:active_orders:{id}` guarded by `rider:cache_ver:{id}` Lua CAS avoids PostgreSQL write/read amplification while enabling sub-millisecond radius queries and 60s offline detection.
3. **Hybrid BullMQ Delayed Jobs + Periodic 2-Second Sweeper**: BullMQ `offer-timeout` jobs handle exact 30s timeout cascades, while a 2s worker sweeper (`DISPATCH_SWEEP_MS=2000`) reconciles overdue pending offers (`expires_at <= NOW()`), recovers up to `1000` unassigned `READY` orders per pass (prioritizing unattempted orders first, writing at most one `DISPATCH_NO_RIDER_AVAILABLE` event per waiting order without BullMQ delayed retry pile-up), and runs `releaseOfflinePrePickupOrders` (cancelling the prior `ACCEPTED` offer, publishing a cleared-rider `status` SSE event to `order:track:{orderId}`, and re-enqueuing the order when an assigned rider goes offline pre-pickup).
4. **Shared `TrackingHub` Multiplexer + SSE vs Dedicated Per-Viewer Sockets**: One `redis.duplicate()` subscriber (`enableReadyCheck: false, enableAutoPipelining: false`) per API instance multiplexes `GET /api/orders/:id/track` and `GET /api/riders/:id/offers/stream` SSE connections without Redis socket exhaustion or missed snapshot-race events.
5. **Same-Restaurant Batching Priority (`<= 1.0 km`, Bonus)**: Inside `fast_dispatch_offer` (`009_batching_distance_cap.sql`), eligible nearby riders already holding an `ACCEPTED` or `READY` order at the same `restaurant_id` (within capacity) are prioritized ahead of idle riders **only when within `1.0 km` of the restaurant** (`(br.rider_id IS NULL OR cand.distance_km > 1.0) ASC, cand.dist_rank ASC`). Beyond `1.0 km`, strict nearest-distance ordering wins so distant batched riders never bypass the nearest free rider. This considers shared-restaurant pickup only (not multi-stop drop-off routing or combined ETA calculations).
6. **Actor-Keyed Rate Limiting + Env Toggle (`RATE_LIMIT_ENABLED`)**: Keying by JWT `actor.id` instead of IP ensures 100 simulated riders sharing one IP never hit false `429` limits while protecting expensive endpoints.
7. **Grounded AI Support (`@google/genai`) + Safe Logging**: Gemini is enforced to execute at least one read-only PostgreSQL/Redis tool (`modelToolCalls > 0`) and guarded on explicit status phrases (`status is X` / `currently X` / `state is X`), falling back deterministically on zero-tool, contradictory, or timed-out responses (`LLM_TIMEOUT_MS`), while Pino's `redactRequestUrl` masks SSE `?token=` query credentials in logs.
