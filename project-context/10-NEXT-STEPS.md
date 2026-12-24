# 10 - Next Steps

## Immediate Next Steps

1. **Commit Hardening & Performance Checkpoint**: Commit all P0 + P1 + Auth Login + Peak Performance changes (`migrations/002`–`006`, `src/cluster.ts`, tests, docs) and push to the public GitHub repository.
2. **Live Deployment & Final Submission Check**:
   - Confirm the GitHub repository is **public** and has commits pushed.
   - Deploy with `ENABLE_EVAL_HOOKS=true`, `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`, `RATE_LIMIT_MAX=3000`, `AUTO_MIGRATE=true`, `PG_POOL_MAX=35` (or run `npm run start:cluster` on multi-core VPS).
     - `GEMINI_API_KEY=<your-key>`
     - `AUTO_MIGRATE=true` and `ENABLE_EMBEDDED_WORKER=true` (if deploying as a single web service; keep `false` if running separate API + Worker services).
   - Open `<live-url>/`, `<live-url>/health`, and `<live-url>/docs` in an **incognito window** and smoke-test `POST /api/auth/login` (never run `npm test:integration` or `scripts/simulate.ts` against a production DB because they truncate test tables).
