# 08 - Architectural Decisions

## ADR-001: Modular Monolith with Separate Worker Entrypoint

- **Decision**: Structure the backend as a feature-modular monolith (`src/modules/*`) in a single codebase/Docker image, exposing two runtime entrypoints: `src/server.ts` (HTTP/SSE) and `src/worker.ts` (BullMQ dispatch worker).
- **Alternatives Considered**: Separate microservices repos; running dispatch inside HTTP `setTimeout`/in-memory promises.
- **Reason**: Matches the brief ("One deployable with clear modules is fine", "async dispatch worker driven by a queue, never inside the HTTP request"), avoids distributed deployment overhead on a 4-day build, and prevents lost timers or blocking HTTP handlers under load.

## ADR-002: Node.js + TypeScript + Fastify

- **Decision**: Use Node.js (`v24`) with TypeScript and Fastify.
- **Alternatives Considered**: Python + FastAPI; Express; NestJS; Go.
- **Reason**: Fastify delivers high HTTP throughput for 5s GPS pings, clean SSE support, native JSON schema/OpenAPI generation (`/docs`), and lightweight ergonomics without NestJS boilerplate.

## ADR-003: PostgreSQL (`pg`) with Explicit SQL Migrations over Heavy ORM

- **Decision**: Use `pg` directly with SQL migrations and explicit transactions (`BEGIN / COMMIT`, `SELECT ... FOR UPDATE`, partial unique indexes).
- **Alternatives Considered**: Prisma, TypeORM, Drizzle.
- **Reason**: Concurrency-critical dispatch acceptance (`active_orders < capacity`, `rider_id IS NULL`, partial unique index on `ACCEPTED` offer) requires exact SQL transaction control with zero ORM overhead or hidden queries.

## ADR-004: Redis GEO + Sorted Set (`last_seen`) for Rider Location Scaling

- **Decision**: Store ephemeral high-frequency rider coordinates in Redis `GEOADD` (`riders:geo`) paired with a `ZSET` (`riders:last_seen`) tracking ping timestamps in milliseconds, instead of updating PostgreSQL on every 5s ping.
- **Alternatives Considered**: PostGIS writes on every 5s ping; in-memory Node Map.
- **Reason**: 100+ riders pinging every 5s (and scaling to 50,000 orders/day) creates sustained write amplification on PostgreSQL. Redis handles `GEOADD` + `ZADD` in O(log N) in-memory, works across multiple API/worker instances, and cleanly filters riders silent for `>= 60s`.

## ADR-005: Hybrid BullMQ Delayed Jobs & Periodic 2s Sweeper (`M4`)

- **Decision**: Use BullMQ (`tomato-dispatch`) on Redis for immediate `dispatch-order` (`jobId` deduplicated) and 30-second delayed `offer-timeout` jobs, paired with a periodic 2-second PostgreSQL/Redis worker sweeper (`DISPATCH_SWEEP_MS=2000`).
- **Alternatives Considered**: Polling PostgreSQL exclusively without push queues; relying purely on infinite BullMQ delayed retry loops (`60x`).
- **Reason**: BullMQ delayed timers deliver low-latency 30s timeout transitions without heavy polling, while the single 2s sweeper cleanly expires overdue `PENDING` offers, re-enqueues waiting `READY` orders without Redis delayed-queue bloat or duplicate `DISPATCH_NO_RIDER_AVAILABLE` events, and runs `releaseOfflinePrePickupOrders`.

## ADR-006: SSE over WebSocket for Live Order Tracking (`M5`)

- **Decision**: Use Server-Sent Events (`GET /api/orders/:id/track`) backed by Redis Pub/Sub.
- **Alternatives Considered**: Socket.IO / raw WebSockets.
- **Reason**: Tracking is unidirectional (server -> customer), SSE works natively over HTTP without upgrade issues on reverse proxies/Render, and is directly listed in the required API contract.

## ADR-007: Native Google Gemini SDK (`@google/genai`) for AI Support (`M7`)

- **Decision**: Use Google's official `@google/genai` SDK (`GEMINI_API_KEY`, default model `gemini-3.5-flash-lite`) with native function/tool calling for `POST /api/support/ask`.
- **Alternatives Considered**: OpenAI SDK / multi-provider wrapper.
- **Reason**: Project uses Gemini API exclusively; `@google/genai` provides direct, low-latency native tool calling and structured schema support without extra compatibility layers.

## ADR-008: Shared `TrackingHub` Multiplexer & Idle-Rider Cache (`M3`, `M5`)

- **Decision**: Share a single `redis.duplicate()` Pub/Sub connection (`createTrackingHub`) across all SSE viewers per API instance, subscribe before reading the initial snapshot to prevent missed mid-read events, and cache `rider:idle:{riderId}` in Redis (30s TTL) so idle 5s GPS pings skip PostgreSQL queries.
- **Alternatives Considered**: One dedicated Redis connection per SSE client; querying PostgreSQL on every 5s rider GPS ping regardless of active deliveries.
- **Reason**: Eliminates Redis connection exhaustion under concurrent tracking viewers while guaranteeing zero dropped updates between snapshot and stream start, and keeps high-frequency idle GPS ingestion entirely in Redis.

## ADR-009: 5-Second Dispatch Sweeper & Advisory-Locked Auto-Migrations

- **Decision**: Run a 5-second worker sweeper that expires overdue `PENDING` offers (`expires_at <= NOW()`) and re-enqueues orphaned unassigned `READY` orders, fail-safely catch queue errors in `transitionOrderStatus`, and serialize `runDatabaseMigrations` with `pg_advisory_lock(88421001)` across both `server.ts` and `worker.ts`.
- **Alternatives Considered**: Relying solely on BullMQ delayed jobs without periodic reconciliation; running uncoordinated migrations from multiple entrypoints.
- **Reason**: Protects against transient Redis outages, missed delayed jobs, or simultaneous API + worker container boots trying to apply SQL migrations concurrently.

## ADR-010: Native `crypto.scryptSync` Auth & Demo Account Seeding

- **Decision**: Implement `POST /api/auth/register`, `POST /api/auth/login`, and `GET /api/auth/me` using Node's built-in `crypto.scryptSync` + `crypto.timingSafeEqual` and optional `SEED_DEMO_USERS` / `npm run seed` instead of adding `bcrypt` or `argon2` native dependencies.
- **Alternatives Considered**: Native C++ `bcrypt` / `argon2` bindings; relying exclusively on `/api/eval/actors`.
- **Reason**: Zero native build toolchain issues in `node:22-alpine` Docker builds, strong memory-hard password hashing, and first-class admin/customer/restaurant/rider login tokens without exposing test-only hooks in production.

## ADR-011: Single-Round-Trip PL/pgSQL Hot Paths & Exact Post-Lock Capacity Verification

- **Decision**: Move multi-step ACID hot paths (`fast_create_order_idempotent`, `fast_dispatch_offer`, `fast_accept_dispatch_offer`) into PL/pgSQL functions (`migrations/004`–`006`) and collapse `processPaymentWebhook` and `transitionOrderStatus` into single SQL CTEs, while re-checking live `dispatch_offers` counts _after_ acquiring `FOR UPDATE OF r SKIP LOCKED`.
- **Alternatives Considered**: Multi-statement JS-orchestrated `BEGIN / COMMIT` transactions; relaxing ACID durability via Redis-only write-behind state.
- **Reason**: Preserves 100% PostgreSQL durability, state-machine enforcement, and zero double assignment while eliminating dozens of sequential network round-trips per order lifecycle and fixing a `READ COMMITTED` `SKIP LOCKED` stale-pending-count race that previously triggered ~10% `409 RIDER_CAPACITY_EXCEEDED` retries under burst load.

## ADR-012: Redis Lua GEO Filtering, Zero-DB Caching, Safe SSE Multiplexer & Multi-Core Cluster

- **Decision**: Use a single Redis Lua script for `findNearbyOnlineRiders`, cache `rider:offers:{id}` + `rider:active_orders:{id}` alongside `rider:idle:{id}`, add an additive SSE offer stream (`GET /api/riders/:id/offers/stream`) using `TrackingHub` (`enableAutoPipelining: false, enableReadyCheck: false, lazyConnect: true` on subscriber sockets), and provide `src/cluster.ts` with automatic per-worker `PG_POOL_MAX` budgeting.
- **Alternatives Considered**: Poll-only Postgres joins on `/offers` and every 5s GPS ping; single-core Node process.
- **Reason**: Keeps Redis Pub/Sub subscribers safe under 100+ concurrent SSE connects (`ERR Can't execute 'info'` prevention), drops repeated polling/tracking DB reads to zero, removes polling delays for real-time rider clients while keeping `GET /api/riders/:id/offers` intact, and prevents Postgres connection exhaustion across clustered processes.

## ADR-013: `<= 1.0 km` Same-Restaurant Batching Priority (Bonus)

- **Decision**: Extend `fast_dispatch_offer` (`migrations/007_batching_and_offline_idx.sql`, refined in `009_batching_distance_cap.sql` with `idx_orders_restaurant_batching`) to prioritize eligible nearby riders holding an `ACCEPTED` or `READY` order at the same `restaurant_id` ahead of unbatched riders **only when `cand.distance_km <= 1.0`** (`(br.rider_id IS NULL OR cand.distance_km > 1.0) ASC, cand.dist_rank ASC`).
- **Alternatives Considered**: Unbounded batching priority across the full 5 km radius; multi-stop route optimization across arbitrary restaurants.
- **Reason**: Unbounded batching allowed a rider 4.4 km away to beat a free rider 11 m from the restaurant, violating nearest-rider expectations. Capping batching priority at `1.0 km` consolidates nearby shared-restaurant pickups strictly within capacity without ever letting far batched riders jump the nearest free rider, while scoping clearly to same-restaurant pickup rather than multi-stop drop-off routing.

## ADR-014: Retry-Free Waiting Recovery & Pre-Pickup Offline Rider Release

- **Decision**: Remove recursive delayed `dispatch-order` retry chaining in favor of single-event `recordNoRiderAvailable` (`WHERE NOT EXISTS`, indexed by `idx_order_events_order_type`) plus periodic `DISPATCH_SWEEP_MS=2000` reconciliation (`LIMIT 1000`, sorting unattempted `READY` orders before previously attempted ones), and add `releaseOfflinePrePickupOrders` (`idx_orders_ready_assigned`) to unassign `READY` (pre-pickup) orders whose rider's Redis `riders:last_seen` ping is absent or older than `RIDER_OFFLINE_SECONDS`, cancelling their prior `ACCEPTED` offer and publishing a `status` SSE event clearing `rider_id`.
- **Alternatives Considered**: Chaining delayed BullMQ retries per waiting order; fixed `LIMIT 200` oldest-first sweep; leaving pre-pickup `READY` orders stuck or omitting SSE notification on release.
- **Reason**: Prevents exponential Redis delayed-job pile-up and large-backlog starvation (newer orders aren't blocked by >200 unservable older orders), while rescuing pre-pickup `READY` orders cleanly and immediately updating connected customer tracking streams without touching `PICKED_UP` food-in-transit orders.

## ADR-015: Managed `rediss://` TLS, Secret-Redacted Logs & Zero-Tool LLM Guard

- **Decision**: Enable TLS SNI (`tls: { servername: url.hostname }`) for `rediss://` URLs in `parseRedisConnection`, scrub `?token=` query values via Pino `serializers.req` (`redactRequestUrl`), reject LLM responses with `modelToolCalls === 0` into `grounded-fallback`, prune finished BullMQ jobs (`removeOnComplete: true, removeOnFail: true`), require `PAYMENT_WEBHOOK_SECRET` from environment with no source default, and gate `admin@tomato.local` seeding behind private `ADMIN_SEED_PASSWORD`.
- **Alternatives Considered**: Unencrypted/SNI-less BullMQ Redis options, default Pino URL logging, trusting LLM text when tools were skipped, hardcoded secret/admin password fallbacks.
- **Reason**: Ensures Render/Upstash managed TLS Redis compatibility, prevents JWT leakage via SSE `?token=` query params and public admin takeover on deployed demo instances, and guarantees `POST /api/support/ask` never serves ungrounded model responses when tools were skipped.

## ADR-016: Unified `orders`-First Lock Ordering (`008_accept_lock_order.sql`), Atomic Offer Reassignment & Cache Version Guard

- **Decision**: Acquire `FOR UPDATE` on `orders` first inside `fast_accept_dispatch_offer` (`migrations/008_accept_lock_order.sql`) matching `transitionOrderStatus`, cancel the prior `ACCEPTED` offer row inside `releaseOfflinePrePickupOrders`'s transaction before re-dispatching, remove duplicate `005` migration, and guard Redis tracking `rider:idle:{id}` / `rider:active_orders:{id}` writes with a Lua CAS check against `rider:cache_ver:{id}`.
- **Alternatives Considered**: Retrying `40P01` deadlocks in application code; relying on bare `DEL` invalidation without version checks.
- **Reason**: Eliminates ABBA `dispatch_offers <-> orders` deadlocks under concurrent accept-vs-cancel races, satisfies `uq_dispatch_offers_accepted_order` when re-assigning an offline pre-pickup rider's order, and prevents in-flight idle GPS pings from overwriting concurrent order acceptance invalidations.
