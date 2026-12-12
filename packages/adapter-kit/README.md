# OwnBot Adapter Kit

Adapter Kit defines the interfaces between the runner and services that perform I/O. The runner consumes the interfaces. [Adapters](../adapters/README.md) supplies implementations.

| Entry point | Responsibility |
| --- | --- |
| [src/index.ts](src/index.ts) | Public exports. |
| [src/interfaces.ts](src/interfaces.ts) | Action and tool gateway interfaces. |
| [src/provider-session.ts](src/provider-session.ts), [src/sandbox.ts](src/sandbox.ts) | Provider process and sandbox ports. |
| [src/artifacts.ts](src/artifacts.ts), [src/semantic-memory.ts](src/semantic-memory.ts) | Artifact and memory service types. |
| [src/background-jobs.ts](src/background-jobs.ts), [src/messaging.ts](src/messaging.ts) | Job and messaging ports. |

This package has no runtime process, environment variables, or package scripts. Check changes with `pnpm typecheck` and the tests at real caller and adapter boundaries. See [Architecture](../../docs/overview.md#package-dependency-direction).
