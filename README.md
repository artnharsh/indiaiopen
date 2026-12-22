# Tomato Live

High-throughput order dispatch and real-time rider tracking backend built with **Node.js, TypeScript, Fastify, PostgreSQL, Redis, and BullMQ**.

> **Status**: Project initialization & AI context foundation complete. Application modules are being built incrementally across Days 1–4, with testing and deployment hardening on Day 5.

## Quick Links
- **AI Agent Rules**: [`AGENTS.md`](./AGENTS.md)
- **Project Context & Docs**: [`project-context/`](./project-context/)
- **Walkthrough Q&A**: [`project-context/11-WALKTHROUGH-QA.md`](./project-context/11-WALKTHROUGH-QA.md)

## Architecture Summary
- **API & SSE Tracking Server** (`src/server.ts`): Fastify HTTP server, JWT RBAC (`customer`, `restaurant`, `rider`, `admin`), schema validation, OpenAPI UI (`/docs`), rate limiting, and SSE live tracking (`GET /api/orders/:id/track`).
- **Async Dispatch Worker** (`src/worker.ts`): BullMQ queue consumer for nearest-rider matching, 30s offer expiry cascades, and Redis Pub/Sub event emission.
- **Storage**:
  - **PostgreSQL**: Transactional source of truth (orders, idempotency keys, payment webhook events, dispatch offers, atomic assignment).
  - **Redis**: High-frequency 5s rider GPS coordinates (`GEOADD` / `GEOSEARCH`), 60s offline detection (`ZSET`), BullMQ queues, and Pub/Sub for SSE.

## Local Setup (Foundation)
1. Copy environment variables:
   ```bash
   cp .env.example .env
   ```
2. Start PostgreSQL and Redis:
   ```bash
   docker compose up -d postgres redis
   ```
3. Install dependencies:
   ```bash
   npm install
   ```
