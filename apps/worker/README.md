# OwnBot worker

The worker processes durable runs, routine fires, and background jobs. It claims interactive runs directly in Postgres and takes background jobs from Graphile Worker, then calls the [runner](../../packages/runner/README.md). The [API](../server/README.md) serves the persisted event stream.

| Entry point | Responsibility |
| --- | --- |
| [src/index.ts](src/index.ts) | Initializes the database, job host, runtime adapters, secret store, and application lifecycle. |
| [src/lifecycle.ts](src/lifecycle.ts) | Starts and stops the run worker, outbox reconciliation, and background services. |
| [src/healthcheck.ts](src/healthcheck.ts) | Reads worker readiness for the production container check. |

## Run

Prepare and migrate Postgres using [Development](../../docs/development.md#start-the-stack). Start the worker with `pnpm --filter @ownbot/worker dev`. Use `pnpm --filter @ownbot/worker start` with explicitly supplied production settings.

Match the API’s database, secrets key, artifact directory, and relevant integration settings. Interactive and routine concurrency and event checkpoint settings are in [Configuration](../../docs/configuration.md#set-run-and-routine-limits).

The maintenance sweep removes chat uploads left unsent for at least 24 hours. A queued message keeps its files until it runs or is removed. Files kept by sent messages remain available in chat history.

## Test

Use `pnpm test:postgres` for background jobs, recovery, and routine dispatch. The end-to-end harness starts the worker with fake providers. See [Development](../../docs/development.md#test-changes) and [Architecture](../../docs/overview.md#admit-and-execute-a-run).
