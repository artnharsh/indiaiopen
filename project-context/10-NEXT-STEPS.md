# 10 - Next Steps

## Immediate Next Steps
1. **Commit 9**: Commit env-toggleable rate limiting, root `GET /` route, unit tests, and updated `project-context/` docs.
2. **Commit 10 — `G1` Integration & Dispatch Race Tests (`tests/integration/`)**:
   - Verify real PostgreSQL + Redis + BullMQ end-to-end flows:
     - Parallel `Promise.all` offer accept races by multiple riders and double-clicks (zero double assignment, zero over-capacity).
     - 30s timeout cascade + post-timeout late accept rejection (`409 OFFER_EXPIRED`).
     - Payment webhook signature, replay rejection, and idempotent order acceptance.
     - Idempotent `POST /api/orders` under concurrent duplicate requests.
3. **Commit 11 — `G2` Load Simulator (`scripts/simulate.ts`)**:
   - Seed 100 riders + restaurants + customers via `/api/eval/actors`, drive 200+ orders and 5s moving rider pings, and verify 0 double assignments and 0 capacity violations.
4. **Commit 12 — Deployment & Final Docs**:
   - Add root `ARCHITECTURE.md` (Mermaid diagram, data model, trade-offs), expand `README.md` (setup, `.env.example`, test logins, feature status, AI usage log), verify no secrets in `git log`, and deploy live.
