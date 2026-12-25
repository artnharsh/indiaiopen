# 05 - API Documentation

> **Status**: All mandatory (`M1`–`M7`), auth (`/api/auth/*`), eval, root landing (`GET /`), and bonus Redis rate-limiting endpoints are implemented.

## Global Conventions

- **Authentication**: `Authorization: Bearer <jwt>` (`customer`, `restaurant`, `rider`, `admin`). SSE endpoints (`/api/orders/:id/track`, `/api/riders/:id/offers/stream`) also accept `?token=<jwt>` for browser `EventSource` compatibility (redacted from HTTP request logs via `redactRequestUrl`).
- **Error Envelope**:
  ```json
  {
    "error": {
      "code": "STRING_ERROR_CODE",
      "message": "Human readable description",
      "details": {},
      "requestId": "req_..."
    }
  }
  ```

## Required & Eval Contract Endpoints

### 0. Root Info & Auth (`M1`)

- **GET `/`** — Public service banner & links.
- **POST `/api/auth/register`**, **POST `/api/auth/login`**, **GET `/api/auth/me`** — Credential auth (`scryptSync`) returning JWT tokens (`customer`, `restaurant`, `rider`, `admin`).

### 1. Eval Actors Seeding (Env-Gated: `ENABLE_EVAL_HOOKS=true`)

- **POST `/api/eval/actors`**
  - Request: `{"riders": number, "restaurants": number, "customers": number, "near": {"lat": number, "lng": number}, "rider_capacity": number}`
  - Response: `{"riders": [{"id", "token", "capacity"}], "restaurants": [{"id", "token"}], "customers": [{"id", "token"}]}`

### 2. Orders (`M2`)

- **POST `/api/orders`** _(Role: `customer`)_
  - Required header: `Idempotency-Key: <string>`
  - Returns created (or idempotently replayed) Order JSON including `id`, `status`, `total`.
- **POST `/api/orders/:id/status`** _(Roles: `restaurant`, `rider`, `customer`, `admin` depending on transition)_
  - Enforces legal transitions: `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED` and valid `CANCELLED` transitions.
- **GET `/api/orders/:id`** _(Roles: owning `customer`, owning `restaurant`, assigned `rider`, `admin`)_
  - Returns Order JSON including `id`, `status`, `total`, timestamps, and assigned rider summary.

### 3. Rider Locations & Dispatch Offers (`M3`, `M4`)

- **POST `/api/riders/:id/location`** _(Role: `rider` matching `:id`)_
  - Ingests `{lat, lng}` pings (5s cadence) into Redis GEO + `last_seen`.
- **GET `/api/riders/:id/offers`** _(Role: `rider` matching `:id` or `admin`)_
  - Response: `{"offers": [{"offer_id", "order_id"}]}`
- **GET `/api/riders/:id/offers/stream`** _(Additive SSE — Role: `rider` matching `:id` or `admin`, Bearer or `?token=`)_
  - Pushes initial active offers snapshot plus live `offer` events in real time without polling delay.
- **POST `/api/riders/:id/offers/:offerId/accept`** _(Role: `rider` matching `:id`)_
  - Atomically claims offer and order within capacity; rejects expired or already-claimed offers.

### 4. Live Tracking (`M5`)

- **GET `/api/orders/:id/track`** _(SSE — Roles: owning `customer`, `admin`)_
  - Streams initial snapshot + real-time `status`, `location`, and `eta_seconds` events.

### 5. Payments Webhook (`M6`)

- **POST `/api/payments/webhook`** _(Public, HMAC verified)_
  - Header: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`
  - Body: `{"id": string, "type": "payment.succeeded", "data": {"order_id": string, "amount": number}}`
  - Rejects forged, replayed, or amount-mismatched (`order.total ± 0.01`) webhooks; idempotently marks payment succeeded and advances order `PLACED -> ACCEPTED`.

### 6. AI Support & Ops (`M7`)

- **POST `/api/support/ask`** _(Roles: `customer`, `admin`)_
  - Answers `"where is my order?"` and `"why is it late?"` using grounded tool calls (`modelToolCalls > 0` enforced + explicit status-phrase check on `status is X` / `currently X` / `state is X`) against live order/dispatch data, plus deterministic fallback and delay reason classification.
- **GET `/api/support/ops/delays`** _(Role: `admin`)_
  - Returns ordered delay classification summary (`ORDER BY created_at ASC`). Requires an admin token (e.g. `admin@tomato.local` seeded with private `ADMIN_SEED_PASSWORD`, or signed `admin` JWT).

### 7. Health & Docs

- **GET `/health`** — Live PostgreSQL & Redis readiness check (`{status, postgres, redis}`).
- **GET `/docs`** — Interactive OpenAPI / Swagger UI.
