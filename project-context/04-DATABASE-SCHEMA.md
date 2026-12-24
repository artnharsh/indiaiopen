# 04 - Database Schema

> **Status**: PostgreSQL DDL (`migrations/001_initial_schema.sql`, `migrations/002_auth_credentials.sql`), Redis GEO/ZSET/Hash location keys, BullMQ (`tomato:dispatch`), and Redis Pub/Sub (`order:track:{orderId}`) are all implemented.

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
- **Constraints & Indexes**:
  - Partial unique index: `UNIQUE (order_id) WHERE status = 'ACCEPTED'` (DB-level guarantee against double assignment).
  - Index `(rider_id, status, expires_at)` for fast `GET /api/riders/:id/offers`.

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
- `order:track:{orderId}` (`Pub/Sub channel`): Live status, coordinates, and ETA events.
- `tomato:dispatch` (`BullMQ`): Queue for `dispatch-order` and 30s delayed `offer-timeout` jobs (`bull:tomato-dispatch:*`).
- `tomato:ratelimit:*`: Per-actor rate-limiting counters when `RATE_LIMIT_ENABLED=true`.
