# 01 - Requirements

## 1. Functional Requirements (Mandatory)

### M1: Auth, Roles, Validation & Error Format

- Support JWT authentication for roles: `customer`, `restaurant`, `rider`, `admin`.
- Enforce strict request/response schema validation on all endpoints.
- Return one consistent JSON error structure across all routes (`error.code`, `error.message`, `error.details`, `error.requestId`).
- Serve interactive OpenAPI documentation at `GET /docs`.

### M2: Order State Machine & Idempotency

- Support `POST /api/orders` requiring an `Idempotency-Key` header (replaying the exact key for the same actor returns the original order without creating a duplicate).
- Enforce legal order transitions: `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`, plus defined `CANCELLED` rules (e.g., reject invalid jumps such as `PLACED -> READY` or `DELIVERED -> CANCELLED`).
- Support `POST /api/orders/:id/status` and `GET /api/orders/:id` (JSON response must include `id`, `status`, `total`).

### M3: Rider Locations

- Support `POST /api/riders/:id/location` optimized for high-frequency pings (every 5 seconds per rider).
- Store and query active rider coordinates efficiently using Redis GEO.
- Automatically treat riders silent for `>= 60 seconds` as offline and exclude them from dispatch.

### M4: Asynchronous Dispatch & Concurrency Safety

- Dispatch MUST run in an async worker driven by a queue — **never** inside the HTTP request handler.
- When an order transitions to `READY`, enqueue a dispatch job.
- Offer the order to the nearest available online rider within radius who has remaining capacity (`active_orders < capacity`).
- Offer expires after **30 seconds**; if unaccepted, cascade to the next eligible rider.
- Endpoints:
  - `GET /api/riders/:id/offers` -> `{"offers": [{"offer_id", "order_id"}]}`
  - `POST /api/riders/:id/offers/:offerId/accept`
- Invariants under parallel dispatch:
  - Zero double assignment (an order is never assigned to two riders).
  - Zero over-capacity assignment (a rider never exceeds `capacity`).
  - Late accepts after timeout/assignment must be cleanly rejected.

### M5: Live Tracking & ETA

- Provide `GET /api/orders/:id/track` via **SSE**.
- Push order status updates, live rider coordinates, and continuously updated ETA in real time.

### M6: Payments Webhook

- Endpoint: `POST /api/payments/webhook`
- Payload: `{"id", "type": "payment.succeeded", "data": {"order_id", "amount"}}`
- Header: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`
- Verify signature against `PAYMENT_WEBHOOK_SECRET` (set to `whsec_aiopen_r2_test` for evaluation), reject forged or stale/replayed webhooks, process events idempotently, and only allow `PLACED -> ACCEPTED` after payment succeeds.

### M7: AI Support

- Endpoint: `POST /api/support/ask`
- Answer `"where is my order?"` and `"why is it late?"` using real tool calls querying live order, rider location, and dispatch data — never fabricating a status.
- Classify delay reasons for operations (e.g., `NO_RIDER_AVAILABLE`, `KITCHEN_DELAY`, `DISPATCH_TIMEOUT_CASCADE`, `TRANSIT_DELAY`, `AWAITING_PAYMENT`, `ON_TIME`).

### Eval & Testing Hooks (Exact Contract)

- `POST /api/eval/actors` (enabled via env flag `ENABLE_EVAL_HOOKS=true`):
  - Input: `{"riders": n, "restaurants": n, "customers": n, "near": {"lat", "lng"}, "rider_capacity": 2}`
  - Output: `{"riders": [{"id", "token", "capacity"}], "restaurants": [{"id", "token"}], "customers": [{"id", "token"}]}`

## 2. Good-to-Have & Bonus Requirements

- **G1**: Integration tests verifying parallel dispatch race safety, late accepts, and webhook replay protection.
- **G2**: Simulator script generating 200+ orders and 100 moving riders.
- **Bonus (In Scope)**: Redis-backed API rate limiting.
- **Out of Initial Scope** _(unless time permits after Day 4)_: 2-order route batching, surge-aware assignment, frontend UI.

## 3. Non-Functional Requirements

- **Scale Target**: 50,000 orders/day in one city; evaluation benchmark of 100 riders & 300 orders in 2 minutes with 0 double assignments.
- **Security**: Never trust client-supplied actor IDs over JWT claims; enforce RBAC; raw-body HMAC verification with constant-time comparison; no secrets in Git.
- **Observability**: Structured JSON logs with `requestId` and `orderId` correlation.
- **Portability**: Containerized via Docker (`Dockerfile` + `docker-compose.yml`).
