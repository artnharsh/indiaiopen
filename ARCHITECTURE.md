# Tomato Live — Architecture

## 1. System Architecture Diagram

```mermaid
flowchart LR
  Clients["Customers / Restaurants / Riders / Eval Harness"] -->|HTTP + JWT| API["Fastify API & SSE Gateway (src/server.ts)"]
  Payment["Mock Payment Provider"] -->|POST /api/payments/webhook (HMAC-SHA256)| API

  API -->|Orders / Idempotency / Offers / Ledger| PG[("PostgreSQL")]
  API -->|5s GPS Pings: GEOADD + ZADD last_seen| Redis[("Redis")]
  API -->|Enqueue READY order| Queue["BullMQ Queue (tomato:dispatch)"]
  API -->|Subscribe order:track:{id}| PubSub["Redis Pub/Sub"]
  API -->|SSE stream| Clients

  Queue --> Worker["Async Dispatch Worker (src/worker.ts)"]
  Worker -->|GEOSEARCH + 60s filter| Redis
  Worker -->|LIMIT 1 FOR UPDATE SKIP LOCKED| PG
  Worker -->|30s Delayed offer-timeout| Queue

  API -->|POST /api/support/ask| Support["AI Support Module"]
  Support -->|Read-Only Grounded Tools| PG
  Support -->|Rider Location & ETA| Redis
  Support -->|Tool Calling| Gemini["Google Gemini API (@google/genai)"]
```

## 2. Module & Process Boundaries

- **Modular Monolith with Decoupled Worker (`src/server.ts` & `src/worker.ts`)**:
  - `src/modules/eval/` — Env-gated (`ENABLE_EVAL_HOOKS`) actor seeding for `riders`, `restaurants`, and `customers`.
  - `src/modules/orders/` — Idempotent order creation (`Idempotency-Key` + `pg_advisory_xact_lock`), strict state machine (`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED` / `CANCELLED`), and `onOrderReady` queue hook.
  - `src/modules/payments/` — Encapsulated raw-body JSON parser, constant-time HMAC-SHA256 `X-Signature` verification, replay timestamp window, idempotent `payment_events` ledger, and atomic `PLACED -> ACCEPTED` transition.
  - `src/modules/riders/` — High-frequency 5s GPS ingestion (`GEOADD`, `ZADD riders:last_seen`, `HSET`), 60s offline exclusion & pruning, plus `GET /offers` and atomic `accept`.
  - `src/modules/dispatch/` — BullMQ queue producer/worker, nearest-rider search, `UNNEST ... LIMIT 1 FOR UPDATE OF r SKIP LOCKED` slot reservation, and 30s delayed offer timeout cascade.
  - `src/modules/tracking/` — Haversine stage-aware ETA computation, Redis Pub/Sub publisher, and `GET /api/orders/:id/track` SSE stream.
  - `src/modules/support/` — `@google/genai` tool-calling orchestrator, read-only DB/Redis tools, and deterministic ops delay-reason classifier.
  - `src/shared/` — Environment config, `AppError` JSON envelope, Pino logger, PostgreSQL pool/transactions/migrations, Redis client, JWT RBAC, and Fastify app factory + rate limiting.

## 3. Data Model

### PostgreSQL (`migrations/001_initial_schema.sql`)

- `users`: `id (UUID PK)`, `role (customer|restaurant|rider|admin)`, `name`, `email`
- `restaurants`: `id (PK/FK -> users)`, `lat`, `lng`
- `riders`: `id (PK/FK -> users)`, `capacity (> 0)`, `active_orders (0..capacity)`, `is_online`, `last_seen_at`
- `orders`: `id`, `customer_id`, `restaurant_id`, `rider_id`, `status`, `payment_status`, `total`, `delivery_lat`, `delivery_lng`, `items (JSONB)`, lifecycle timestamps (`ready_at`, `assigned_at`, `picked_up_at`, `delivered_at`, `cancelled_at`)
- `idempotency_keys`: `PK (actor_id, key)`, `request_hash`, `order_id`, `response_status`, `response_body`
- `payment_events`: `event_id (PK)`, `order_id`, `event_type`, `amount`, `signature_timestamp`
- `dispatch_offers`: `id`, `order_id`, `rider_id`, `status`, `attempt_number`, `expires_at`, partial unique index `UNIQUE (order_id) WHERE status = 'ACCEPTED'`, partial unique index `UNIQUE (order_id, rider_id) WHERE status = 'PENDING'`
- `order_events`: Audit timeline (`ORDER_PLACED`, `PAYMENT_SUCCEEDED`, `DISPATCH_OFFERED`, `DISPATCH_OFFER_EXPIRED`, `DISPATCH_NO_RIDER_AVAILABLE`, `RIDER_ASSIGNED`, etc.)

### Redis

- `riders:geo` (`GEO`) — Active rider coordinates (`GEOADD` / `GEOSEARCH`)
- `riders:last_seen` (`ZSET`) — Millisecond ping timestamps for 60s offline exclusion & pruning
- `rider:pos:{riderId}` (`HASH`, TTL `120s`) — Fast O(1) coordinate lookup for SSE ETA updates
- `order:track:{orderId}` (`Pub/Sub`) — Real-time status, location, and ETA events
- `tomato:dispatch` (`BullMQ`) — Async `dispatch-order` and 30s delayed `offer-timeout` jobs
- `tomato:ratelimit:*` — Per-actor rate-limiting counters when `RATE_LIMIT_ENABLED=true`

## 4. Key Trade-Offs & Concurrency Guarantees

1. **PostgreSQL (`pg`) SQL Transactions vs Heavy ORM**: Direct SQL gives deterministic control over `SELECT ... FOR UPDATE`, `pg_advisory_xact_lock`, partial unique indexes (`uq_dispatch_offers_accepted_order`), and single-row `LIMIT 1 FOR UPDATE OF r SKIP LOCKED` candidate reservation — preventing double assignment and over-capacity under parallel bursts.
2. **Redis GEO + `last_seen` ZSET vs Relational GPS Writes**: Writing 5s rider GPS pings only to Redis (`O(log N)`) avoids PostgreSQL write amplification while enabling sub-millisecond radius queries and 60s offline detection.
3. **BullMQ Delayed Jobs vs In-Memory `setTimeout` / DB Cron**: Delayed `offer-timeout` jobs survive process restarts and distribute cleanly across workers without polling PostgreSQL.
4. **SSE + `redis.duplicate()` vs WebSockets**: Order tracking is server-to-client; SSE runs over standard HTTP (`X-Accel-Buffering: no`) without WebSocket upgrade fragility behind reverse proxies.
5. **Actor-Keyed Rate Limiting + Env Toggle (`RATE_LIMIT_ENABLED`)**: Keying by JWT `actor.id` instead of IP ensures 100 simulated riders sharing one IP never hit false `429` limits while protecting expensive endpoints.
6. **Grounded AI Support (`@google/genai`)**: Gemini must invoke read-only PostgreSQL/Redis tools (`get_order_status`, `get_dispatch_history`, `get_rider_location_and_eta`, `classify_delay_reason`) before answering, backed by a deterministic tool-grounded fallback if external API quota fails.
