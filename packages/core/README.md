# OwnBot core

This package holds shared policy decisions and event projection logic. The [runner](../runner/README.md) calls it to decide actions and maintain the run and message view. Its only workspace dependency is [Contracts](../contracts/README.md).

| Entry point | Responsibility |
| --- | --- |
| [src/index.ts](src/index.ts) | Public exports. |
| [src/policy](src/policy) | Boundaries, rule matching, safety, and review decisions. |
| [src/project.ts](src/project.ts), [src/coalesce.ts](src/coalesce.ts) | Event projection and delta coalescing. |
| [src/message.ts](src/message.ts), [src/run-state.ts](src/run-state.ts) | Message and run state helpers. |

This library has no process configuration or package scripts. Callers pass policy and runtime context into it.

```bash
pnpm exec vitest run packages/core/src
pnpm typecheck
```

See [Approvals and boundaries](../../docs/approvals-and-boundaries.md) for policy order and [Architecture](../../docs/overview.md) for event persistence.
