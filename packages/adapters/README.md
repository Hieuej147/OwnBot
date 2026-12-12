# OwnBot adapters

Adapters implement the I/O interfaces used by the API, worker, and runner. They translate provider protocols, guard outbound requests, and talk to the computer supervisor.

| Entry point | Responsibility |
| --- | --- |
| [src/index.ts](src/index.ts) | Public exports. |
| [src/providers](src/providers) | Provider session adapters and protocol handling. |
| [src/guarded-http.ts](src/guarded-http.ts), [src/endpoint-url.ts](src/endpoint-url.ts) | Outbound address and HTTP checks. |
| [src/mcp-connector.ts](src/mcp-connector.ts), [src/composio-connector.ts](src/composio-connector.ts) | Integration clients. |
| [src/sandbox-factory.ts](src/sandbox-factory.ts), [src/docker-sandbox.ts](src/docker-sandbox.ts) | Create and use sandbox providers. |
| [src/background-jobs.ts](src/background-jobs.ts) | Postgres-backed queue integration. |
| [src/local-artifact-store.ts](src/local-artifact-store.ts), [src/secrets.ts](src/secrets.ts) | File storage and encrypted secrets. |

The app processes supply the adapter configuration. See [Configuration](../../docs/configuration.md) for environment variables. This package has no own service or pnpm scripts.

```bash
pnpm exec vitest run packages/adapters/src
pnpm typecheck
```

Use [Testkit](../testkit/README.md) for integration tests with fake providers or guarded external services. Keep host actions behind the [runner gateway](../../docs/overview.md#runs-tools-and-approvals).
