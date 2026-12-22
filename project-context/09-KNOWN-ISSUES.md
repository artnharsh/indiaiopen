# 09 - Known Issues & Risks

## Current Known Issues
- None (no application code written yet).

## Tracked Risks & Mitigations
1. **Dependencies not yet installed**: `package.json` is initialized for Commit 1; `npm install` must be run before typechecking/running tests.
2. **External LLM availability during evaluation (`M7`)**: If `LLM_API_KEY` is missing or rate-limited during automated evals, `POST /api/support/ask` must fail safely or use deterministic tool-backed formatting without ever fabricating order statuses (to be designed carefully on Day 4).
3. **Clock skew in payment webhook timestamps (`M6`)**: `X-Signature` replay window (`t=<unix seconds>`) should allow a reasonable tolerance (e.g., 300s) while rejecting stale/future timestamps cleanly.
