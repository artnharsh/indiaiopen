# 00 - Project Overview: Tomato Live

## 1. Purpose

**Tomato Live** is a high-throughput food delivery order dispatch and real-time rider tracking backend built to handle **50,000 orders/day** in a single city. When a restaurant marks an order `READY`, the system asynchronously matches and assigns the nearest free rider within seconds, enforces strict exclusivity and rider capacity limits, streams live rider GPS coordinates and dynamic ETAs to customers, verifies payment webhooks, and provides grounded AI support answers.

## 2. Problem Statement

Real-time on-demand delivery backends fail under concurrency and high-frequency telemetry when:

- Dispatch runs synchronously inside HTTP handlers or lacks atomic locking, leading to **double assignment** (two riders for one order) or **over-capacity** riders.
- High-frequency rider GPS pings (every 5 seconds) overload relational databases.
- Delayed or unverified payment webhooks allow unpaid orders into kitchen/dispatch pipelines.
- Customer support LLMs hallucinate order statuses instead of reading real transactional state.

## 3. Target Users & Actors

- **Customer (`customer`)**: Places idempotent orders, subscribes to live order status and rider ETA streams, asks AI support questions.
- **Restaurant (`restaurant`)**: Manages order preparation lifecycle and marks orders `READY` to trigger dispatch.
- **Rider (`rider`)**: Streams 5-second GPS location pings, polls/receives delivery offers, accepts offers within 30s, and updates pickup/delivery completion.
- **Admin / Ops (`admin`)**: Monitors system operations and delay-reason classifications.
- **Automated Evaluation / Load Simulator**: Exercises `/api/eval/actors`, `/api/riders/:id/offers`, `/api/payments/webhook`, and high-concurrency dispatch flows.

## 4. Core Capabilities

- **M1**: JWT RBAC authentication (`customer`, `restaurant`, `rider`, `admin`), strict schema validation, consistent error envelope, OpenAPI `/docs`.
- **M2**: Strict order state machine (`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED` + cancellation rules) and idempotent order creation (`Idempotency-Key`).
- **M3**: High-frequency rider location ingestion (`5s` pings) backed by Redis GEO with automatic 60-second offline detection.
- **M4**: Queue-driven async dispatch worker with nearest-rider search, 30s acceptance timeout cascade, zero double assignment, and strict rider capacity enforcement.
- **M5**: Real-time customer tracking via Server-Sent Events (`SSE`) with continuously updating ETA.
- **M6**: HMAC-SHA256 signed payment webhook verification (`X-Signature`), replay protection, idempotent processing, and payment-gated order acceptance.
- **M7**: Grounded AI support (`POST /api/support/ask`) using real tool calls (no invented statuses) plus ops delay-reason classification.
- **G1 & G2**: Dispatch concurrency race integration tests and a 200-order / 100-rider moving simulator.
- **Bonus**: Redis-backed rate limiting.

## 5. Delivery Timeline

- **Days 1–4**: Incremental commit-by-commit feature build (`M1`–`M7` + rate limiting).
- **Day 5**: Integration & race testing (`G1`), load simulation (`G2`), Docker/Render deployment, and final verification.
