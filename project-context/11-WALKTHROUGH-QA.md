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
- **Status**: Planned architecture (implementation scheduled for Day 3 — `M3`).
- **Planned Answer** *(to be updated with exact Redis pipeline/benchmarks once built)*:
  - 5s GPS pings are **not** written to PostgreSQL. Instead, `POST /api/riders/:id/location` executes a single **Redis pipeline**:
    - `GEOADD riders:geo <lng> <lat> <riderId>` — O(log N) in-memory geospatial index.
    - `ZADD riders:last_seen <nowMs> <riderId>` — O(log N) activity index used to exclude riders silent `>= 60s`.
    - `HSET rider:pos:<riderId>` — stores latest coordinates/timestamp for O(1) lookup by SSE ETA updates.
  - At 1,000 active riders pinging every 5s (`200 writes/sec`), Redis processes this in sub-millisecond latency with zero relational table lock contention.

---

## Feature Implementation Log (Updated After Every Commit)

### Commit 1: Project Initialization & AI Context Engineering
- **What was built**: Modular monolith architecture blueprint, persistent `project-context/` (`00`–`11`), root `AGENTS.md`, TypeScript/Fastify/Vitest/ESLint/Prettier config, `.env.example`, `.gitignore`, `Dockerfile`, and `docker-compose.yml`.
- **Why**: Establishes strict module boundaries, single-process/worker separation, and cross-session AI memory before writing application code, preventing premature coupling or ad-hoc architectural drift.
- **Q: Why use a single repo with two entrypoints (`server.ts` and `worker.ts`) instead of microservices?**
  - **A**: Microservices add network hops, distributed transactions, and deployment friction on a 4-day build. Two entrypoints in one modular monolith satisfy the async queue requirement cleanly while sharing domain types, DB migrations, and Redis configuration.
