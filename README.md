# Tomato Live

High-throughput order dispatch and real-time rider tracking backend built with **Node.js, TypeScript, Fastify, PostgreSQL, Redis, BullMQ, SSE, and Google Gemini**.

---

## Live Deployment

- **API Root**: [https://tomatolive.duckdns.org](https://tomatolive.duckdns.org)
- **Swagger Docs**: [https://tomatolive.duckdns.org/docs](https://tomatolive.duckdns.org/docs)
- **Health Check**: [https://tomatolive.duckdns.org/health](https://tomatolive.duckdns.org/health)

---

## Feature Status

| Requirement    | Description                                                                                                                                                       | Status                                                                                                  |
| :------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------ |
| **M1**         | JWT auth & RBAC (`customer`, `restaurant`, `rider`, `admin`), Zod validation, consistent `AppError` JSON envelope, OpenAPI `/docs`                                | Implemented & Tested                                                                                    |
| **M2**         | Order state machine (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + `CANCELLED`) & idempotent `POST /api/orders` (`Idempotency-Key`)                       | Implemented & Tested                                                                                    |
| **M3**         | High-frequency 5s rider GPS ingestion (`Redis GEOADD` + `ZSET last_seen`), 60s offline detection & pruning                                                        | Implemented & Tested                                                                                    |
| **M4**         | Decoupled BullMQ async dispatch worker (`src/worker.ts`), 30s offer timeout cascade, zero double assignment & strict capacity enforcement                         | Implemented & Tested                                                                                    |
| **M5**         | Live SSE tracking (`GET /api/orders/:id/track`) with Redis Pub/Sub & Haversine dynamic ETA                                                                        | Implemented & Tested                                                                                    |
| **M6**         | Raw-body HMAC-SHA256 payment webhook (`POST /api/payments/webhook`), replay window, idempotent `payment_events`, payment-gated acceptance                         | Implemented & Tested                                                                                    |
| **M7**         | Grounded AI support (`POST /api/support/ask`) via `@google/genai` tool calls + ops delay classifier (`GET /api/support/ops/delays`)                               | Implemented & Tested                                                                                    |
| **Eval Hooks** | Env-gated `POST /api/eval/actors`, `GET /api/riders/:id/offers`, `POST /api/payments/webhook`                                                                     | Implemented & Tested                                                                                    |
| **G1**         | Integration test suite for dispatch races, accept/cancel lock order, retry backlog guard, batching (`<= 1 km` cap), offline reassignment + SSE & timeout cascades | 12/12 Passing (`12.82s` tests / `13.67s` runner)                                                        |
| **G2**         | 100-rider moving GPS & 200–300 order load simulator (`scripts/simulate.ts`)                                                                                       | Verified (Local: `300/300` in `3.12s`, `96.03 orders/sec`; Live EC2: `300/300` in `88.9s` w/ 40s waves) |
| **Bonus**      | Env-toggleable Redis rate limiting (`RATE_LIMIT_ENABLED`, per-actor JWT keying) + `<= 1 km` same-restaurant batching priority (`007`, `009`)                      | Implemented & Tested                                                                                    |

---

## API & Tracking Endpoints

- **Root / Health / Docs** (public, works in incognito):
  - `GET /` — Service status & links
  - `GET /health` — PostgreSQL & Redis readiness check
  - `GET /docs` — Interactive OpenAPI / Swagger UI
- **Auth & Eval Hook** (`ENABLE_EVAL_HOOKS=true`):
  - `POST /api/auth/register` — Register customer, restaurant, or rider account
  - `POST /api/auth/login` — Email/password login returning JWT
  - `GET /api/auth/me` — Authenticated user profile
  - `POST /api/eval/actors` — Batch actor seeding for automated evaluation
- **Orders & Payments**:
  - `POST /api/orders` _(requires `Idempotency-Key` header)_
  - `GET /api/orders/:id`
  - `POST /api/orders/:id/status`
  - `POST /api/payments/webhook` _(requires `X-Signature: t=<unix>,v1=<hmac-sha256>`)_
- **Riders & Dispatch**:
  - `POST /api/riders/:id/location`
  - `GET /api/riders/:id/location`
  - `GET /api/riders/:id/offers`
  - `GET /api/riders/:id/offers/stream` _(additive SSE real-time push offers stream)_
  - `POST /api/riders/:id/offers/:offerId/accept`
- **Realtime Tracking (SSE)**:
  - `GET /api/orders/:id/track` — Server-Sent Events stream (`Content-Type: text/event-stream`), emitting standard `data: <json>\n\n` frames (`snapshot`, `status`, `location` with `eta_seconds`) and `: heartbeat` keepalives.
- **AI Support (`M7`)**:
  - `POST /api/support/ask` — Grounded tool names: `get_order_status`, `get_dispatch_history`, `get_rider_location_and_eta`, `classify_delay_reason`, `get_latest_customer_order`.
  - `GET /api/support/ops/delays` — Admin delay classification summary.

---

## Local Setup & Running

1. **Copy environment template**:

   ```bash
   cp .env.example .env
   ```

   Key variables in [`.env.example`](./.env.example):
   - `DATABASE_URL` / `REDIS_URL` (plus optional `POSTGRES_PORT` / `REDIS_PORT` host overrides)
   - `JWT_SECRET`
   - `ENABLE_EVAL_HOOKS=true`
   - `PAYMENT_WEBHOOK_SECRET` _(required env var, no source default; set to `whsec_aiopen_r2_test` for eval testing)_
   - `RATE_LIMIT_ENABLED=true` (`RATE_LIMIT_MAX=3000`, `RATE_LIMIT_WINDOW_MS=60000`)
   - `SEED_DEMO_USERS=true` (`DEMO_USER_PASSWORD=TomatoDemo!2026` for non-admin demo accounts; optional private `ADMIN_SEED_PASSWORD` to seed `admin@tomato.local`)
   - `GEMINI_API_KEY` & `GEMINI_MODEL=gemini-3.5-flash-lite` (`LLM_TIMEOUT_MS=8000`)
   - `ENABLE_EMBEDDED_WORKER=false` & `AUTO_MIGRATE=false` _(set both to `true` for single-container deployments such as Render)_
   - `PG_POOL_MAX=35`, `DISPATCH_CONCURRENCY=64`, `DISPATCH_SWEEP_MS=2000` _(Postgres pool, worker parallelism, and 2s recovery/offline sweep interval)_

2. **Install dependencies & start PostgreSQL + Redis**:

   ```bash
   npm install
   docker compose up -d --wait postgres redis
   ```

3. **Run database migrations**:

   ```bash
   npm run migrate
   ```

4. **Start API server and Async Dispatch Worker**:
   ```bash
   # Terminal 1 (API + SSE)
   npm run dev

   # Terminal 2 (BullMQ Dispatch Worker)
   npm run dev:worker
   # Or run multi-core HTTP + worker cluster in production:
   npm run build && npm run start:cluster
   ```
   Or run the full stack in Docker Compose (`docker-compose.yml` for local, or `docker-compose.prod.yml` + `Caddyfile` for EC2 HTTPS):
   ```bash
   docker compose --profile full up --build
   ```

---

## Test Logins / Seeding Eval Actors

1. **Seeded Demo Accounts** (seeded automatically when `SEED_DEMO_USERS=true`, or run `make seed` / `npm run seed`):
   - Non-admin demo accounts (`customer@tomato.local`, `restaurant@tomato.local`, `rider@tomato.local`) use `DEMO_USER_PASSWORD` (default `TomatoDemo!2026`).
   - Ops admin (`admin@tomato.local` — required for `GET /api/support/ops/delays`) is only seeded/updated when a private `ADMIN_SEED_PASSWORD` (`>= 8` chars) is explicitly configured in the environment.
     Login via `POST /api/auth/login` with `{"email": "customer@tomato.local", "password": "<DEMO_USER_PASSWORD>"}` (or register new users via `POST /api/auth/register`).

2. **Batch Eval Actors** via `POST /api/eval/actors` (when `ENABLE_EVAL_HOOKS=true`):

```bash
curl -s -X POST http://localhost:3000/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{
    "riders": 2,
    "restaurants": 1,
    "customers": 1,
    "near": { "lat": 12.9716, "lng": 77.5946 },
    "rider_capacity": 2
  }'
```

Use the returned `token` in `Authorization: Bearer <token>` headers for each role (`rider`, `restaurant`, `customer`).

---

## Verified Benchmarks

- **Test Parameters**: `300` orders, `100` moving riders, `rider_capacity = 2` (`scripts/simulate.ts`, `concurrency=25`, `mode=poll-300ms`).
- **Context Note**: Live EC2 includes internet TLS round-trip time plus sustained polling and GPS load across 40s simulated ride waves; Local Docker isolates raw dispatch engine and PostgreSQL `FOR UPDATE` throughput.

### Run 1 — Live EC2 HTTPS (`https://tomatolive.duckdns.org`, `deliveryMs=40000`)

- **Completion**: `300 / 300` orders delivered in `88.9s` (`88,914 ms`)
- **Throughput**: `3.37 orders/sec` (bounded by two 40s delivery waves across 200 rider slots) · `218.2 HTTP req/sec` (`19,401` total requests: `15,500` offer polls, `1,800` GPS pings)
- **Reliability**: `0` failed orders · `0` rate-limit (`429`) hits

| Operation        | p50 (ms) | p95 (ms) |
| :--------------- | -------: | -------: |
| `offersPoll`     |     25.8 |    248.1 |
| `locationPing`   |     35.4 |    174.4 |
| `orderDeliver`   |     39.8 |    424.0 |
| `paymentWebhook` |    176.3 |    355.2 |
| `orderCreate`    |    167.8 |    782.7 |
| `orderReady`     |    211.0 |    482.6 |
| `orderPickup`    |    217.8 |    414.5 |
| `offerAccept`    |    237.0 |    506.5 |

### Run 2 — Local Docker (`localhost`, `deliveryMs=150`)

- **Completion**: `300 / 300` orders delivered in `3.12s` (`3,124 ms`)
- **Throughput**: `96.03 orders/sec` · `736.6 HTTP req/sec` (`2,301` total requests: `400` offer polls, `100` GPS pings)
- **Reliability**: `0` double assignments · `0` capacity violations · `0` rate-limit (`429`) hits

| Operation        | p50 (ms) | p95 (ms) |
| :--------------- | -------: | -------: |
| `offersPoll`     |     62.1 |    130.6 |
| `locationPing`   |     26.3 |     95.5 |
| `orderDeliver`   |     40.8 |     93.9 |
| `paymentWebhook` |     29.6 |     87.8 |
| `orderCreate`    |     42.2 |    146.5 |
| `orderReady`     |     52.2 |    145.1 |
| `orderPickup`    |     42.5 |     67.0 |
| `offerAccept`    |     44.5 |     75.1 |

---

## Testing & Simulator

```bash
# Static checks
npm run format:check
npm run typecheck
npm run lint
npm run build

# Unit tests (9 files, 54 tests)
npm test

# Integration race tests (12 tests; requires running Postgres + Redis)
npm run test:integration

# Load simulator (default 200 orders, 100 moving riders; configurable)
SIM_ORDERS=300 SIM_RIDERS=100 npm run sim
SIM_ORDERS=300 SIM_RIDERS=100 SIM_USE_STREAM=true SIM_CONCURRENCY=50 npm run sim
SIM_ORDERS=300 SIM_RIDERS=100 SIM_DELIVERY_MS=5000 SIM_USE_STREAM=true npm run sim

# Remote HTTPS simulator run (realistic 40s waves)
NODE_OPTIONS="--dns-result-order=ipv4first" SIM_BASE_URL=https://tomatolive.duckdns.org SIM_ORDERS=300 SIM_DELIVERY_MS=40000 SIM_TIMEOUT_MS=180000 npm run sim
```

---

## Documentation & AI Context

- **Architecture & Trade-offs**: [`ARCHITECTURE.md`](./ARCHITECTURE.md)
- **Walkthrough Q&A**: [`project-context/11-WALKTHROUGH-QA.md`](./project-context/11-WALKTHROUGH-QA.md)
- **Persistent Context Docs**: [`project-context/`](./project-context/)
- **Agent Governance Rules**: [`AGENTS.md`](./AGENTS.md)

---

## AI Usage Log

- **Development & Architecture (Antigravity)**: Designed the modular monolith layout, PostgreSQL schemas/migrations, Redis GEO/PubSub tracking, BullMQ dispatch workers, test suites, simulator, and `project-context/` documentation iteratively with human-directed checkpoints, testing, and manual verification.
- **Independent Audit & Bug Discovery (Claude)**: Audited the codebase across concurrency, empty-DB migrations, secret handling, batching distance limits, and SSE gaps — catching the `accept` vs `cancel` lock inversion deadlock, missing `ACCEPTED` offer cancellation on offline release, duplicate `005` migration, unbounded batching priority over closer free riders, and tracking `idle` cache race.
- **Runtime AI Feature (`M7`)**: Uses `@google/genai` (`gemini-3.5-flash-lite`) bound to read-only PostgreSQL/Redis tool calls (`modelToolCalls > 0` + explicit status-phrase guard) so customer and ops answers remain grounded in live system state.
