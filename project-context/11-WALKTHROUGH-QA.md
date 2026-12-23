# 11 - Walkthrough Questions & Answers

> **Purpose**: Living interview and evaluation walkthrough log. Every time a feature or module is implemented, this file MUST be updated with:
> 1. **What was built & Why** (concrete file/symbol references and design rationale).
> 2. **Walkthrough Questions & Answers** covering edge cases, concurrency, scaling, and trade-offs.

---

## Mandatory Brief Walkthrough Questions (Tracked Across Implementation)

### Q1. How do you prevent double assignment (and over-capacity assignment)?
- **Status**: Planned architecture (implementation scheduled for Day 3 — `M4`).
- **Planned Answer** *(to be updated with exact SQL/Lua/code details once built)*:
  - Defense-in-depth across **PostgreSQL** and **Redis**:
    1. **PostgreSQL atomic conditional update + partial unique index**: Acceptance runs inside a single DB transaction (`BEGIN ... COMMIT`):
       - `UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = NOW() WHERE id = $offerId AND rider_id = $riderId AND status = 'PENDING' AND expires_at > NOW()`
       - `UPDATE orders SET rider_id = $riderId, assigned_at = NOW() WHERE id = $orderId AND rider_id IS NULL AND status = 'READY'`
       - `UPDATE riders SET active_orders = active_orders + 1 WHERE id = $riderId AND active_orders < capacity`
       - Plus a PostgreSQL partial unique index `UNIQUE (order_id) WHERE status = 'ACCEPTED'` on `dispatch_offers`.
    2. If two riders race or a rider double-clicks, only one transaction can satisfy `rider_id IS NULL` and `active_orders < capacity`; any conflicting transaction sees `0` affected rows and rolls back cleanly with `409 Conflict`.

### Q2. What happens when a rider accepts after the 30-second timeout?
- **Status**: Planned architecture (implementation scheduled for Day 3 — `M4`).
- **Planned Answer** *(to be updated with exact job/transaction behavior once built)*:
  - When the 30s BullMQ delayed `offer:timeout` job fires, it atomically marks `dispatch_offers.status = 'EXPIRED'` *only if* `status = 'PENDING'`, and cascades by re-enqueuing dispatch for the next nearest eligible rider.
  - If the original rider sends `POST /api/riders/:id/offers/:offerId/accept` at `t = 31s`:
    - Either the offer is already `EXPIRED` (or `expires_at <= NOW()` even in the millisecond before the worker runs), so the atomic `UPDATE ... WHERE status = 'PENDING' AND expires_at > NOW()` affects `0` rows.
    - The endpoint returns a deterministic `409 Conflict` / `410 Gone` (`OFFER_EXPIRED`) error envelope, never mutating the order or incrementing `active_orders`.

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
