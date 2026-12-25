# 10 - Next Steps

## Immediate Next Steps

1. **Commit Final Audit & Batching Checkpoint**: Commit all security, deadlock, `<= 1.0 km` batching cap (`009_batching_distance_cap.sql`), offline-release SSE, sweep backlog, and support prompt refinements (`migrations/001`–`009` without duplicate `005`, `src/cluster.ts`, `.github/workflows/ci.yml`, tests, docs) and push to the public GitHub repository so GitHub Actions CI passes.
2. **Live Deployment & Final Submission Check**:
   - Confirm the GitHub repository is **public** and CI passes on `main`.
   - Deploy on a non-sleeping host with explicit `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`, private `ADMIN_SEED_PASSWORD`, strong `JWT_SECRET`, `ENABLE_EVAL_HOOKS=true`, `RATE_LIMIT_MAX=3000`, `AUTO_MIGRATE=true`, `PG_POOL_MAX=35`, `DISPATCH_SWEEP_MS=2000` (plus `ENABLE_EMBEDDED_WORKER=true` if single-container).
     - Add the verified live URL to `README.md` once deployed.
     - Run a full end-to-end order lifecycle against the live URL from outside the host, and verify `/`, `/health`, and `/docs` in an **incognito window** (never run `npm test:integration` or `scripts/simulate.ts` against a production DB because they truncate test tables).
