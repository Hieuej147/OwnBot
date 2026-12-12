# API rules

- Keep Hono routes at the HTTP boundary. Use services for orchestration and keep database and runner internals out of route imports. Reuse [shared schemas](../../packages/contracts/AGENTS.md).
- Resolve the authenticated user and check ownership before using client IDs. Preserve the hidden 404 for invalid, missing, or unauthorized IDs.
- Let domain failures reach [`mapHttpError`](src/http/errors.ts) via `app.onError`. After SSE starts, let the runner emit `RUN_ERROR`. Use the shared logger for redaction and correlation IDs.
- Add characterization tests before moving logic across layers. Preserve responses, pre-stream order, transactions, and usage. Import exceptions can only shrink.

From the repo root, run `pnpm exec vitest run apps/server/src/architecture-boundary.test.ts`. Run `pnpm test:postgres` for changes to API behavior backed by Postgres.
