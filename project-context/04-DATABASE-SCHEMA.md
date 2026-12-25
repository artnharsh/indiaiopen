# 04 - Database Schema

> **Status**: PostgreSQL DDL (`migrations/001_initial_schema.sql` through `migrations/007_batching_and_offline_idx.sql`), PL/pgSQL single-RTT hot-path functions, Redis GEO/ZSET/Hash/Lua keys, BullMQ (`tomato-dispatch`), and Redis Pub/Sub (`order:track:{orderId}` + per-rider `riderOffersStreamChannel`) are all implemented.

## Relational Tables (PostgreSQL)

### 1. `users` (Actors: `customer`, `restaurant`, `rider`, `admin`)

- `id` (UUID, PK)
- `role` (`TEXT` / enum: `customer | restaurant | rider | admin`, NOT NULL)
- `name` (`TEXT`)
- `email` (`TEXT`, UNIQUE, nullable for eval actors)
- `password_hash` (`TEXT`, nullable for eval actors, scrypt `salt:hash`)
- `created_at` (`TIMESTAMPTZ`, default `NOW()`)

### 2. `restaurants`

- `id` (UUID, PK, FK -> `users.id`)
- `lat` (`DOUBLE PRECISION`, NOT NULL)
- `lng` (`DOUBLE PRECISION`, NOT NULL)
- `created_at` (`TIMESTAMPTZ`, default `NOW()`)

### 3. `riders`

- `id` (UUID, PK, FK -> `users.id`)
- `capacity` (`INTEGER`, NOT NULL, default `2`, CHECK `capacity > 0`)
- `active_orders` (`INTEGER`, NOT NULL, default `0`, CHECK `active_orders >= 0 AND active_orders <= capacity`)
- `is_online` (`BOOLEAN`, NOT NULL, default `false`)
- `last_seen_at` (`TIMESTAMPTZ`)
- `created_at` (`TIMESTAMPTZ`, default `NOW()`)

### 4. `orders`

- `id` (UUID, PK)
- `customer_id` (`UUID`, FK -> `users.id`, NOT NULL)
- `restaurant_id` (`UUID`, FK -> `restaurants.id`, NOT NULL)
- `rider_id` (`UUID`, FK -> `riders.id`, nullable)
- `status` (`TEXT`, NOT NULL: `PLACED | ACCEPTED | READY | PICKED_UP | DELIVERED | CANCELLED`)
- `payment_status` (`TEXT`, NOT NULL: `PENDING | SUCCEEDED | FAILED`)
- `total` (`INTEGER` or `NUMERIC(10,2)`, NOT NULL — exact representation TBD with currency cents vs decimal in Day 1 migration)
- `delivery_lat` (`DOUBLE PRECISION`, NOT NULL)
- `delivery_lng` (`DOUBLE PRECISION`, NOT NULL)
- `items` (`JSONB`, NOT NULL)
- `ready_at`, `assigned_at`, `picked_up_at`, `delivered_at`, `cancelled_at` (`TIMESTAMPTZ`, nullable)
- `created_at`, `updated_at` (`TIMESTAMPTZ`)
- **Indexes**: `(status, created_at)`, `(customer_id, created_at DESC)`, `(rider_id, status)`.

### 5. `idempotency_keys`

- `key` (`TEXT`, NOT NULL)
- `actor_id` (`UUID`, NOT NULL)
- `request_hash` (`TEXT`, NOT NULL)
- `order_id` (`UUID`, FK -> `orders.id`, NOT NULL)
- `response_status` (`INTEGER`, NOT NULL)
- `response_body` (`JSONB`, NOT NULL)
- `created_at` (`TIMESTAMPTZ`)
- **Constraint**: `PRIMARY KEY (actor_id, key)`.

### 6. `payment_events`

- `event_id` (`TEXT`, PK) — webhook `id` for idempotent deduplication
- `order_id` (`UUID`, FK -> `orders.id`, NOT NULL)
- `event_type` (`TEXT`, NOT NULL)
- `amount` (`INTEGER` or `NUMERIC(10,2)`, NOT NULL)
- `signature_timestamp` (`BIGINT`, NOT NULL)
- `processed_at` (`TIMESTAMPTZ`, default `NOW()`)

### 7. `dispatch_offers`

- `id` (`UUID`, PK)
- `order_id` (`UUID`, FK -> `orders.id`, NOT NULL)
- `rider_id` (`UUID`, FK -> `riders.id`, NOT NULL)
- `status` (`TEXT`, NOT NULL: `PENDING | ACCEPTED | EXPIRED | REJECTED | CANCELLED`)
- `attempt_number` (`INTEGER`, NOT NULL)
- `expires_at` (`TIMESTAMPTZ`, NOT NULL)
- `responded_at` (`TIMESTAMPTZ`, nullable)
- `created_at` (`TIMESTAMPTZ`, default `NOW()`)
- **Indexes & Functions (`migrations/003_perf_indexes.sql`–`009`)**:
  - Partial unique indexes: `UNIQUE (order_id) WHERE status = 'ACCEPTED'`, `UNIQUE (order_id, rider_id) WHERE status = 'PENDING'`.
  - Operational indexes: `(rider_id, status, expires_at)`, `idx_dispatch_offers_order_pending`, `idx_dispatch_offers_pending_expires`, `idx_orders_ready_unassigned`, `idx_orders_restaurant_batching` (`(restaurant_id, rider_id) WHERE rider_id IS NOT NULL AND status IN ('ACCEPTED', 'READY')`), `idx_orders_ready_assigned` (`(assigned_at) WHERE status = 'READY' AND rider_id IS NOT NULL`), and `idx_order_events_order_type` (`(order_id, event_type)`).
  - PL/pgSQL functions: `fast_create_order_idempotent`, `fast_dispatch_offer` (`009_batching_distance_cap.sql`: post-lock capacity re-verification + `<= 1.0 km` same-restaurant batching priority returning `(outcome, offer_id, rider_id, expires_at_ms, batched)`), and `fast_accept_dispatch_offer` (`008_accept_lock_order.sql` locks `orders` before `dispatch_offers` to prevent accept-vs-cancel deadlocks).

### 8. `order_events` (Audit Timeline for Tracking & AI Support)

- `id` (`BIGSERIAL`, PK)
- `order_id` (`UUID`, FK -> `orders.id`, NOT NULL)
- `event_type` (`TEXT`, NOT NULL)
- `metadata` (`JSONB`, default `'{}'`)
- `created_at` (`TIMESTAMPTZ`, default `NOW()`)

## Redis Data Structures (Ephemeral / High-Throughput)

- `riders:geo` (`GEO`): Stores online rider coordinates (`GEOADD` / `GEOSEARCH`).
- `riders:last_seen` (`ZSET`): Member `riderId`, score `unix_ms` of latest ping (filter `>= now - 60000`).
- `rider:pos:{riderId}` (`HASH`, TTL `120s`): Latest `lat`, `lng`, `updated_at` for fast SSE ETA calculation.
- `rider:idle:{riderId}` (`STRING`, TTL `30s`/`60s`) & `rider:active_orders:{riderId}` (`STRING`, TTL `15s`): Skip PostgreSQL queries on 5s GPS pings for both idle and active riders.
- `rider:offers:{riderId}` (`HASH`) & `rider:offers_synced:{riderId}` (`STRING`, TTL `30s`): Cache active pending offers for `0`-DB polling reads.
- `order:track:{orderId}` (`Pub/Sub channel`): Live status, coordinates, and ETA events.
- `rider:offers:stream:{riderId}` (`Pub/Sub channel`): Real-time offer push stream events.
- `tomato:dispatch` (`BullMQ`): Queue for `dispatch-order` and 30s delayed `offer-timeout` jobs (`bull:tomato-dispatch:*`).
- `tomato:ratelimit:*`: Per-actor rate-limiting counters when `RATE_LIMIT_ENABLED=true`.
