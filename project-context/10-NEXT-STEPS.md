# 10 - Next Steps

## Immediate Next Steps
1. **Commit 4**: Commit the `M6` Payment Webhook module, unit tests, and updated `project-context/` docs.
2. **Continue Day 2 — Commit 5 (`M3` Rider Location Store)**:
   - Implement `src/modules/riders/riders.service.ts` and `riders.routes.ts`:
     - `POST /api/riders/:id/location`: validates `{lat, lng}` and JWT ownership (`rider` matching `:id` or `admin`).
     - Executes a single Redis pipeline (`GEOADD riders:geo`, `ZADD riders:last_seen`, `HSET rider:pos:{id}`) so 5s GPS pings never hit PostgreSQL.
     - Query helper `findNearbyOnlineRiders` (`GEOSEARCH` + filter by `last_seen >= now - 60s` + available DB capacity) ready for Day 3 dispatch.
   - Add unit tests for Redis GEO pipeline writes and 60s offline filtering, update `11-WALKTHROUGH-QA.md`, and stop at **Commit 5**.
