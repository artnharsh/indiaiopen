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

## ADR-005: BullMQ Delayed Jobs for 30s Dispatch Offer Timeouts

- **Decision**: Use BullMQ on Redis for `dispatch:order` jobs and 30-second delayed `offer:timeout` jobs.
- **Alternatives Considered**: Polling PostgreSQL every second with `cron`; in-memory `setTimeout`.
- **Reason**: In-memory timers are lost on crash/restart and don't scale horizontally; DB polling wastes IOPS and adds latency. BullMQ delayed jobs persist in Redis and trigger deterministically at 30s.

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
