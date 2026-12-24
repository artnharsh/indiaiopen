# AGENTS.md — AI Development Rules & Project Governance

This repository (`Tomato Live`) uses a persistent context system in `project-context/` to maintain continuity across sessions. Every AI agent and developer working on this codebase MUST follow these rules strictly.

---

## Mandatory Workflow

### Before Every Task

1. Read `AGENTS.md`.
2. Read the project overview (`project-context/00-PROJECT-OVERVIEW.md`).
3. Check the current development status (`project-context/06-DEVELOPMENT-STATUS.md`) and task tracker (`project-context/07-TASK-TRACKER.md`).
4. Read relevant architectural decisions (`project-context/02-ARCHITECTURE.md`, `project-context/08-ARCHITECTURAL-DECISIONS.md`).
5. Inspect the actual source files related to the task before editing.
6. Identify reusable existing implementations in `src/shared/` and `src/modules/`.

### During Development

1. Follow the established architecture (modular monolith `src/modules/*` + decoupled `src/worker.ts`; **never** run dispatch matching inside HTTP handlers).
2. Never duplicate existing functionality — reuse helpers in `src/shared/`.
3. Avoid unnecessary files and folders.
4. Keep functions and modules focused, readable, and maintainable.
5. Never modify unrelated functionality.
6. Do not introduce new npm dependencies without clear justification.
7. Never assume undocumented implementations exist; verify in source files.
8. Ask before making major architectural changes or altering evaluation contracts (`/api/eval/actors`, `/api/riders/:id/offers`, `/api/payments/webhook`, `/api/orders*`).
9. Maintain security and error-handling standards:
   - Use JWT claims for actor identity/RBAC (never trust body/param overrides over JWT except authorized `admin` or env-gated eval hooks).
   - Return the single consistent JSON error envelope via `AppError`.
   - Never commit `.env`, secrets, API keys, or credentials.
10. Prefer simple, maintainable solutions over unnecessary complexity.

### After Every Task

1. Review all modified files.
2. Remove unused imports and dead code.
3. Run relevant tests, linting, formatting, and typecheck/build checks (`npm run typecheck`, `npm run lint`, `npm test`).
4. Update `project-context/06-DEVELOPMENT-STATUS.md` (including the 5-point Session Handover).
5. Update `project-context/07-TASK-TRACKER.md`.
6. Record any important architectural decisions in `project-context/08-ARCHITECTURAL-DECISIONS.md` (and schema/API updates in `04`/`05` if applicable).
7. Document unresolved issues or risks in `project-context/09-KNOWN-ISSUES.md`.
8. Update `project-context/10-NEXT-STEPS.md`.
9. Update `project-context/11-WALKTHROUGH-QA.md` with _what was built, why, and walkthrough Q&A_ for the implemented feature.
10. Provide a concise summary of created, modified, and deleted files, and **stop at the logical commit checkpoint** so changes are committed incrementally (commit-by-commit workflow across Days 1–5).

---

## Project-Specific Guardrails

- **Exact Eval Contracts**: Do not alter the request/response schemas or routes for:
  - `POST /api/eval/actors` (gated by `ENABLE_EVAL_HOOKS`)
  - `GET /api/riders/:id/offers`
  - `POST /api/payments/webhook` (`X-Signature` HMAC-SHA256 verification)
  - `POST /api/orders` (`Idempotency-Key` header), `POST /api/orders/:id/status`, `GET /api/orders/:id`
  - `POST /api/riders/:id/location`, `POST /api/riders/:id/offers/:offerId/accept`
  - `GET /api/orders/:id/track`, `POST /api/support/ask`, `GET /docs`
- **Commit-by-Commit Discipline**: Never build multiple unrelated days/features in one giant uncommitted batch. Notify the user whenever a commit checkpoint is reached.
