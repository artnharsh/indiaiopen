# 10 - Next Steps

## Immediate Next Steps

1. **Commit Final Audit & Batching Checkpoint**: Commit all P0 + P1 + Same-Restaurant Batching changes (`migrations/002`–`007`, `src/cluster.ts`, `.github/workflows/ci.yml`, expanded tests, docs) and push to the public GitHub repository so GitHub Actions CI runs green.
2. **Live Deployment & Final Submission Check**:
   - Confirm the GitHub repository is **public** and CI passes on `main`.
   - Deploy with `ENABLE_EVAL_HOOKS=true`, `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`, `RATE_LIMIT_MAX=3000`, `AUTO_MIGRATE=true`, `PG_POOL_MAX=35`, `DISPATCH_SWEEP_MS=2000` (or run `npm run start:cluster` on multi-core VPS).
     - `GEMINI_API_KEY=<your-key>`
     - `AUTO_MIGRATE=true` and `ENABLE_EMBEDDED_WORKER=true` (if deploying as a single web service; keep `false` if running separate API + Worker services).
   - Open `<live-url>/`, `<live-url>/health`, and `<live-url>/docs` in an **incognito window** and smoke-test `POST /api/auth/login` (never run `npm test:integration` or `scripts/simulate.ts` against a production DB because they truncate test tables).
