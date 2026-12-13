# OwnBot runner

The API and worker share this package to run bot turns, process events, and execute approved tools.

At the start of a chat turn the runner prepares stored attachments. It sends supported parts to a permitted remote agent or copies files into the bot’s computer through the action gateway. The bot receives a reason for any file that could not be delivered.

| Path | Responsibility |
| --- | --- |
| [`src/executor`](src/executor) | Run lifecycle, provider CLI, and remote AG-UI runtimes. |
| [`src/agui`](src/agui) | AG-UI event ingestion and normalization. |
| [`src/gateway`](src/gateway) and [`src/tools`](src/tools) | Policy, audit, approval, and tool dispatch. |
| [`src/services`](src/services) | Shared run, schedule, and job services. |

Use the [runner rules](AGENTS.md) for focused checks and [Architecture](../../docs/overview.md#runs-tools-and-approvals) for the flow across processes.

## Configure from a host process

[The environment parser](src/env.ts) reads app settings such as policy mode, run time limits, remote agent limits, and integration settings. Supply matching configuration to API and worker. See [Configuration](../../docs/configuration.md).

The library has no standalone service or package scripts. [src/index.ts](src/index.ts) exports the entry points and the API and worker wire their dependencies.

## Test

```bash
pnpm exec vitest run packages/runner/src apps/server/src/architecture-boundary.test.ts
```

Run `pnpm test:postgres` for changes to admission, authorization, persistence, or tool policy. Use fake runtime and provider sessions in automated tests.
