# OwnBot Client Core

The web and mobile apps use this package to normalize history and fold live and resumed events into conversation state. They also share file validation and upload messages here. Each app manages its own draft, picker, and transport. Client Core depends on [Contracts](../contracts/README.md).

| Entry point | Responsibility |
| --- | --- |
| [src/index.ts](src/index.ts) | Public exports. |
| [src/history-messages.ts](src/history-messages.ts) | Turn persisted history into client message data. |
| [src/resume-fold.ts](src/resume-fold.ts) | Fold resumed events into the current view. |
| [src/normalize-snapshots.ts](src/normalize-snapshots.ts) | Normalize snapshots before rendering. |
| [src/query-keys.ts](src/query-keys.ts) | Shared query cache keys. |
| [src/thread-read.ts](src/thread-read.ts) | Choose which displayed chat position to mark read during a visit. |

This library has no runtime settings or package scripts. Verify changes from the root.

```bash
pnpm exec vitest run packages/client-core/src apps/web/src/web-boundary.test.ts
pnpm typecheck
```

Use the [client API guide](../contracts/README.md) when changing history or reconnect behavior.
