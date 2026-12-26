# 10 - Next Steps

## Immediate Next Steps

1. **Commit & Push Final README & Context Checkpoint**: Commit `README.md` (Live Deployment links + Live EC2 & Local Docker Benchmarks) and updated `project-context/` files (`06`, `07`, `10`), then push to `origin/main` and confirm `.github/workflows/ci.yml` passes.
2. **Verify Live Submission State**:
   - **Pre-Submission EC2 DB Hygiene Reminder**: Before final submission, clean leftover simulator/eval rows (`email IS NULL`) on EC2 Postgres (`DELETE FROM orders WHERE customer_id IN (SELECT id FROM users WHERE email IS NULL) OR restaurant_id IN (SELECT id FROM users WHERE email IS NULL) OR rider_id IN (SELECT id FROM users WHERE email IS NULL); DELETE FROM users WHERE email IS NULL;`) so the live DB starts spotless for judges while preserving `@tomato.local` logins.
   - Confirm the GitHub repository is **public** and CI is green on `main`.
   - Open `https://tomatolive.duckdns.org/`, `https://tomatolive.duckdns.org/health`, and `https://tomatolive.duckdns.org/docs` in an **incognito window** to verify public evaluator access (already verified via HTTPS `HTTP/2 200` and external `300`-order simulation).
   - Keep the EC2 instance running (`docker compose -f docker-compose.prod.yml up -d`) and never point `npm test:integration` or unisolated DB resets at production without expecting `TRUNCATE` resets on eval tables.
