# Contract rules

- Put shared HTTP and event wire schemas here. Keep this package free of imports from other `@ownbot` packages.
- Share request and response parsers across the API and clients. Check both ends of a wire change, including clients using older payloads and SSE reconnect cursors.
- Keep sandbox and screen wire contracts separate from host orchestration. Update the [client API guide](README.md) for public contract changes.

From the repo root, run `pnpm exec vitest run packages/contracts/src apps/server/src/architecture-boundary.test.ts` and `pnpm typecheck`. Cover changed wire behavior at a real caller as well.
