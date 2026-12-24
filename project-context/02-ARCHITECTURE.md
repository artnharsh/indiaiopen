# 02 - System Architecture

## 1. Architectural Style

**Modular Monolith with Decoupled Async Worker** — one TypeScript codebase and one deployable Docker image exposing two process entrypoints:

1. **API & Realtime Server (`src/server.ts`)**: Fastify HTTP API, schema validation, JWT RBAC, rate limiting, OpenAPI `/docs`, and SSE tracking stream (`GET /api/orders/:id/track`).
2. **Async Dispatch Worker (`src/worker.ts`)**: BullMQ consumer processing dispatch jobs, managing 30-second offer expiry timers, cascading unaccepted offers, and publishing tracking events over Redis Pub/Sub.

## 2. Folder & Module Boundaries

```text
src/
├── config/            # Validated environment config (Zod)
├── shared/
│   ├── auth/          # JWT helpers & RBAC preHandlers
│   ├── db/            # PostgreSQL pool, transaction helper, SQL migration runner
│   ├── errors/        # Typed AppError classes + Fastify global error handler
│   ├── http/          # Fastify app builder, Swagger /docs, rate limiter
│   ├── logger/        # Pino structured logger
│   └── redis/         # ioredis client + Lua atomic dispatch scripts
├── modules/
│   ├── eval/          # Env-gated /api/eval/actors seeding hook
│   ├── orders/        # Order creation (idempotency), state machine, queries
│   ├── payments/      # Webhook HMAC verification, event ledger, payment-gated accept
│   ├── riders/        # 5s GPS ingestion (Redis GEO), offers list, offer acceptance
│   ├── dispatch/      # BullMQ queue producer, worker, radius search, 30s cascade
│   ├── tracking/      # SSE stream + Redis Pub/Sub + Haversine/speed ETA
│   └── support/       # LLM tool-calling agent + ops delay-reason classifier
├── server.ts          # HTTP/SSE entrypoint
└── worker.ts          # Background queue worker entrypoint
```

**Boundary Rules**:

- Modules do not reach into another module's internal tables directly when a module service method exists.
- `shared/` contains zero business/domain logic.
- HTTP route handlers only validate, authenticate, delegate to services, and format responses; dispatch matching never runs inside an HTTP request.

## 3. Core Data Flows

### A. Order & Payment Flow (`M2`, `M6`)

1. Customer calls `POST /api/orders` with `Idempotency-Key` -> order saved in PostgreSQL as `PLACED` atomically with idempotency record.
2. Payment provider calls `POST /api/payments/webhook` with `X-Signature` -> raw body verified via HMAC-SHA256 + timestamp window -> event ID recorded idempotently -> order transitions `PLACED -> ACCEPTED` (or marked paid/accepted for restaurant prep).

### B. Location Ingestion Flow (`M3`)

1. Rider calls `POST /api/riders/:id/location` every ~5s.
2. Handler runs a Redis pipeline (`GEOADD riders:geo`, `ZADD riders:last_seen`, `HSET rider:meta:{id}`), keeping relational DB free of 5s write load.
3. Reads/dispatch filter out riders whose `last_seen` score is older than `now - 60s`.
4. If the rider currently has active assigned order(s), coordinates + recomputed ETA are published to `order:track:{orderId}` on Redis Pub/Sub.

### C. Async Dispatch & Acceptance Flow (`M4`)

1. Restaurant calls `POST /api/orders/:id/status` -> `READY`.
2. Service persists `READY` in PostgreSQL and enqueues `dispatch:order` job in BullMQ.
3. Worker fetches nearby online riders via Redis `GEOSEARCH` + `last_seen >= now - 60s` + available capacity, creates a 30s `PENDING` offer, and schedules a 30s delayed `offer:timeout` BullMQ job.
4. Rider calls `POST /api/riders/:id/offers/:offerId/accept`:
   - Atomic PostgreSQL transaction checks: offer is `PENDING` and unexpired, order is still `READY` with `rider_id IS NULL`, and rider `active_orders < capacity`.
   - Updates `offers.status = 'ACCEPTED'`, `orders.rider_id = riderId`, `riders.active_orders = active_orders + 1`, and expires sibling offers.
   - Publishes assignment + ETA event to Redis Pub/Sub.
5. If 30s expires first, `offer:timeout` job marks offer `EXPIRED` (only if still `PENDING`) and re-enqueues dispatch excluding previously timed-out/declined riders.

### D. Live Tracking (`M5`) & AI Support (`M7`)

- `GET /api/orders/:id/track` opens an SSE stream, sends the current order snapshot + ETA immediately, subscribes to `order:track:{orderId}`, and forwards live updates with heartbeat pings.
- `POST /api/support/ask` executes read-only tool calls against order, offer/dispatch, and rider-location services, then returns a grounded answer and structured delay classification.
