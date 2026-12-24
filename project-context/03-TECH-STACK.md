# 03 - Tech Stack

## Verified Runtime Environment

- **Node.js**: `v24.21.0`
- **npm**: `11.19.0` (pnpm `11.14.0` also available)
- **Docker**: `29.10.2` (Docker Compose `5.8.1`)

## Application Stack (Target Packages — TBD exact installed lock versions until `npm install`)

| Layer                | Technology                                       | Purpose                                                                                       |
| :------------------- | :----------------------------------------------- | :-------------------------------------------------------------------------------------------- |
| Language             | TypeScript                                       | Strict static typing across API, worker, and tests                                            |
| Web Framework        | Fastify (`fastify`)                              | Low-overhead HTTP routing, JSON schema validation, SSE streaming                              |
| OpenAPI Docs         | `@fastify/swagger` + `@fastify/swagger-ui`       | Auto-generated OpenAPI 3 spec & UI at `/docs`                                                 |
| Rate Limiting        | `@fastify/rate-limit`                            | Redis-backed request rate limiting (Bonus)                                                    |
| Validation           | `zod` + `fastify-type-provider-zod` (or TypeBox) | Runtime input validation + Swagger schema generation (TBD exact choice during Day 1 setup)    |
| Primary DB           | PostgreSQL (`pg`)                                | ACID transactions, `FOR UPDATE` locking, idempotency, order/payment state                     |
| Cache / GEO / PubSub | Redis (`ioredis`)                                | `GEOADD`/`GEOSEARCH` rider positions, 60s last-seen tracking, Pub/Sub for SSE                 |
| Async Queue          | BullMQ (`bullmq`)                                | Dispatch queue, delayed 30s offer timeout jobs, worker retries                                |
| Auth                 | `jsonwebtoken` (or `@fastify/jwt`)               | JWT signing/verification for `customer`, `restaurant`, `rider`, `admin`                       |
| AI Support (M7)      | `@google/genai`                                  | Native Google Gemini API client with grounded tool calling (`GEMINI_API_KEY`, `GEMINI_MODEL`) |
| Logging              | `pino` (built into Fastify)                      | Structured JSON logging                                                                       |
| Testing              | `vitest`                                         | Unit tests and parallel concurrency integration tests (`G1`)                                  |
| Linting / Formatting | `eslint` + `prettier`                            | Code quality and consistent formatting                                                        |
| Containerization     | Docker + Docker Compose                          | Local Postgres/Redis/API/Worker orchestration & Render deployment readiness                   |
