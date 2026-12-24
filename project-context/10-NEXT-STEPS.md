# 10 - Next Steps

## Immediate Next Steps
1. **Commit 10**: Commit `G1` integration race tests, BullMQ/Postgres concurrency fixes, and updated `project-context/` docs.
2. **Next — Commit 11 (`G2` Load Simulator)**:
   - Implement `scripts/simulate.ts` (`npm run sim`):
     - Seeds 100 riders (`capacity = 2`), restaurants, and customers via `POST /api/eval/actors`.
     - Streams 5s moving rider GPS pings (`POST /api/riders/:id/location`).
     - Fires 200–300 orders (`POST /api/orders` -> `POST /api/payments/webhook` -> `POST /api/orders/:id/status` `READY`), polls `GET /api/riders/:id/offers`, accepts offers, transitions `PICKED_UP` -> `DELIVERED`, and prints throughput + DB integrity verification (0 double assignments, 0 over-capacity).
   - Run the simulator live against `server.ts` + `worker.ts` and record observed benchmark metrics.
3. **Final — Commit 12**:
   - Create root `ARCHITECTURE.md` (Mermaid diagram, data model, trade-offs), expand `README.md` (setup, `.env.example`, test logins, feature status, AI usage log), verify no secrets in git history, and deploy live.
