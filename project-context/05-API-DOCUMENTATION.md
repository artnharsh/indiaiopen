# 05 - API Documentation

> **Status**: `/health`, `/docs`, `POST /api/eval/actors`, `/api/orders*`, `POST /api/payments/webhook`, `/api/riders/:id/location`, `GET /api/riders/:id/offers`, and `POST /api/riders/:id/offers/:offerId/accept` are implemented. Remaining routes (`tracking`, `support`) are planned for Day 4.

## Global Conventions
- **Authentication**: `Authorization: Bearer <jwt>` (`customer`, `restaurant`, `rider`, `admin`).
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

### 1. Eval Actors Seeding (Env-Gated: `ENABLE_EVAL_HOOKS=true`)
- **POST `/api/eval/actors`**
  - Request: `{"riders": number, "restaurants": number, "customers": number, "near": {"lat": number, "lng": number}, "rider_capacity": number}`
  - Response: `{"riders": [{"id", "token", "capacity"}], "restaurants": [{"id", "token"}], "customers": [{"id", "token"}]}`

### 2. Orders (`M2`)
- **POST `/api/orders`** *(Role: `customer`)*
  - Required header: `Idempotency-Key: <string>`
  - Returns created (or idempotently replayed) Order JSON including `id`, `status`, `total`.
- **POST `/api/orders/:id/status`** *(Roles: `restaurant`, `rider`, `customer`, `admin` depending on transition)*
  - Enforces legal transitions: `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED` and valid `CANCELLED` transitions.
- **GET `/api/orders/:id`** *(Roles: owning `customer`, owning `restaurant`, assigned `rider`, `admin`)*
  - Returns Order JSON including `id`, `status`, `total`, timestamps, and assigned rider summary.

### 3. Rider Locations & Dispatch Offers (`M3`, `M4`)
- **POST `/api/riders/:id/location`** *(Role: `rider` matching `:id`)*
  - Ingests `{lat, lng}` pings (5s cadence) into Redis GEO + `last_seen`.
- **GET `/api/riders/:id/offers`** *(Role: `rider` matching `:id` or `admin`)*
  - Response: `{"offers": [{"offer_id", "order_id"}]}`
- **POST `/api/riders/:id/offers/:offerId/accept`** *(Role: `rider` matching `:id`)*
  - Atomically claims offer and order within capacity; rejects expired or already-claimed offers.

### 4. Live Tracking (`M5`)
- **GET `/api/orders/:id/track`** *(SSE — Roles: owning `customer`, `admin`)*
  - Streams initial snapshot + real-time `status`, `location`, and `eta_seconds` events.

### 5. Payments Webhook (`M6`)
- **POST `/api/payments/webhook`** *(Public, HMAC verified)*
  - Header: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`
  - Body: `{"id": string, "type": "payment.succeeded", "data": {"order_id": string, "amount": number}}`
  - Rejects forged or replayed signatures; idempotently marks payment succeeded and advances order `PLACED -> ACCEPTED`.

### 6. AI Support (`M7`)
- **POST `/api/support/ask`** *(Roles: `customer`, `admin`)*
  - Answers `"where is my order?"` and `"why is it late?"` using grounded tool calls against live order/dispatch data, plus delay reason classification for ops.

### 7. Health & Docs
- **GET `/health`** — Liveness & readiness (DB/Redis connectivity TBD in Day 1).
- **GET `/docs`** — Interactive OpenAPI / Swagger UI.
