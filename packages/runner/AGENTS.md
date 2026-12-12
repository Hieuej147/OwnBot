# Runner rules

- Keep execution independent of Hono, the API, and the web app. Use the [workspace boundary test](../../apps/server/src/architecture-boundary.test.ts) for package direction.
- Check ownership before running or resuming a turn. Scope thread, message, and run IDs to the user and thread before using them.
- Route every tool invocation through `govern()`. Preserve policy checks, audit-before-effect, deduplication, and approval replay checks. Keep the `ask` fallback for eligible host tools requested by remote agents and the final deny fallback in `rules` mode.
- Emit `RUN_ERROR` for failures after SSE opens. Preserve event ordering, cancellation, and usage recording when refactoring.

From the repo root, run `pnpm exec vitest run packages/runner/src apps/server/src/architecture-boundary.test.ts`. Run `pnpm test:postgres` for execution, authorization, or policy changes that touch persisted state.
