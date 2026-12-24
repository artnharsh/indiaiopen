# 08 - Architectural Decisions

## ADR-001: Modular Monolith with Separate Worker Entrypoint
- **Decision**: Structure the backend as a feature-modular monolith (`src/modules/*`) in a single codebase/Docker image, exposing two runtime entrypoints: `src/server.ts` (HTTP/SSE) and `src/worker.ts` (BullMQ dispatch worker).
- **Alternatives Considered**: Separate microservices repos; running dispatch inside HTTP `setTimeout`/in-memory promises.
- **Reason**: Matches the brief ("One deployable with clear modules is fine", "async dispatch worker driven by a queue, never inside the HTTP request"), avoids distributed deployment overhead on a 4-day build, and prevents lost timers or blocking HTTP handlers under load.

## ADR-002: Node.js + TypeScript + Fastify
- **Decision**: Use Node.js (`v24`) with TypeScript and Fastify.
- **Alternatives Considered**: Python + FastAPI; Express; NestJS; Go.
- **Reason**: Fastify delivers high HTTP throughput for 5s GPS pings, clean SSE support, native JSON schema/OpenAPI generation (`/docs`), and lightweight ergonomics without NestJS boilerplate.

## ADR-003: PostgreSQL (`pg`) with Explicit SQL Migrations over Heavy ORM
- **Decision**: Use `pg` directly with SQL migrations and explicit transactions (`BEGIN / COMMIT`, `SELECT ... FOR UPDATE`, partial unique indexes).
- **Alternatives Considered**: Prisma, TypeORM, Drizzle.
- **Reason**: Concurrency-critical dispatch acceptance (`active_orders < capacity`, `rider_id IS NULL`, partial unique index on `ACCEPTED` offer) requires exact SQL transaction control with zero ORM overhead or hidden queries.

## ADR-004: Redis GEO + Sorted Set (`last_seen`) for Rider Location Scaling
- **Decision**: Store ephemeral high-frequency rider coordinates in Redis `GEOADD` (`riders:geo`) paired with a `ZSET` (`riders:last_seen`) tracking ping timestamps in milliseconds, instead of updating PostgreSQL on every 5s ping.
- **Alternatives Considered**: PostGIS writes on every 5s ping; in-memory Node Map.
- **Reason**: 100+ riders pinging every 5s (and scaling to 50,000 orders/day) creates sustained write amplification on PostgreSQL. Redis handles `GEOADD` + `ZADD` in O(log N) in-memory, works across multiple API/worker instances, and cleanly filters riders silent for `>= 60s`.

## ADR-005: BullMQ Delayed Jobs for 30s Dispatch Offer Timeouts
- **Decision**: Use BullMQ on Redis for `dispatch:order` jobs and 30-second delayed `offer:timeout` jobs.
- **Alternatives Considered**: Polling PostgreSQL every second with `cron`; in-memory `setTimeout`.
- **Reason**: In-memory timers are lost on crash/restart and don't scale horizontally; DB polling wastes IOPS and adds latency. BullMQ delayed jobs persist in Redis and trigger deterministically at 30s.

## ADR-006: SSE over WebSocket for Live Order Tracking (`M5`)
- **Decision**: Use Server-Sent Events (`GET /api/orders/:id/track`) backed by Redis Pub/Sub.
- **Alternatives Considered**: Socket.IO / raw WebSockets.
- **Reason**: Tracking is unidirectional (server -> customer), SSE works natively over HTTP without upgrade issues on reverse proxies/Render, and is directly listed in the required API contract.

## ADR-007: Native Google Gemini SDK (`@google/genai`) for AI Support (`M7`)
- **Decision**: Use Google's official `@google/genai` SDK (`GEMINI_API_KEY`, default model `gemini-3.5-flash-lite`) with native function/tool calling for `POST /api/support/ask`.
- **Alternatives Considered**: OpenAI SDK / multi-provider wrapper.
- **Reason**: Project uses Gemini API exclusively; `@google/genai` provides direct, low-latency native tool calling and structured schema support without extra compatibility layers.
