# OwnBot API

The Hono API exposes sign-in, JSON routes, AG-UI SSE, and an optional computer screen relay. It admits durable work. The [worker](../worker/README.md) executes that work with the [runner](../../packages/runner/README.md).

| Entry point | Responsibility |
| --- | --- |
| [src/index.ts](src/index.ts) | Opens the database, validates settings, starts the API and optional relay, and handles shutdown. |
| [src/app.ts](src/app.ts) | Wires authentication, routes, services, and tool configuration. |
| [src/routes](src/routes) | Parses HTTP input, maps response contracts, and delegates to services. |
| [src/services](src/services) | Orchestrates authorized operations and uses the database or runner. |
| [src/http](src/http) | Shared transport concerns, including errors, client IP, limits, and screen proxy. |
| [production](production) | Build, backup, and production database initialization scripts. |

## Run

Follow [Development](../../docs/development.md#start-the-stack) to prepare Postgres and start the worker and web app. Start the API separately from the checkout root with `pnpm --filter @ownbot/server dev`. Use `pnpm --filter @ownbot/server start` for the production Node entry point with explicitly supplied settings.

The API defaults to port `3000`. `GET /health` checks database connectivity. Use the [configuration reference](../../docs/configuration.md) for auth, storage, and relay settings. The [client guide](../../packages/contracts/README.md) lists HTTP and event contracts.

Chat lists include unread state and the bot overview counts unread chats for the signed-in person. Clients update that state using the position from displayed history. A successful change reaches the reader's other devices as a `thread-read` or `channel-read` hint with the new position through the authenticated change feed, which every API replica receives from Postgres `LISTEN`.

Authenticated users can upload one file per request for a bot they can use. Retrying with the same upload ID returns the same file. A chat send carries artifact IDs, which the server resolves under the sender’s account and bot before admitting the run. See the [chat file endpoints](../../packages/contracts/README.md#chat-files).

## Test

```bash
pnpm exec vitest run apps/server/src
pnpm test:postgres
```

Use the Postgres suite for persisted API behavior. Follow the [API rules](AGENTS.md) and the [architecture boundary test](src/architecture-boundary.test.ts) when changing transports or services.
