# Web rules

- Keep access decisions on the server. Render the host's state and send user intent through the API client. Parse responses with shared contract schemas.
- Keep imports within the layers enforced by [web-boundary.test.ts](src/web-boundary.test.ts). Use `@ownbot/contracts` and `@ownbot/client-core` for shared workspace code. Existing exceptions can only shrink.
- Use fake providers in E2E and sample data in screenshots. Cover changes to reconnect, approval, and cancellation at the user flow when they affect visible behavior.

From the repo root, run `pnpm exec vitest run apps/web/src` and `pnpm test:e2e` for browser flows. Browser and Docker setup is in [Development](../../docs/development.md#test-databases).
