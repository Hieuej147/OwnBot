# OwnBot Testkit

Testkit composes fake provider sessions, database fixtures, and integration harnesses. It exercises boundaries across the API, worker, runner, and computer without requiring a real provider account.

| Entry point | Responsibility |
| --- | --- |
| [src/index.ts](src/index.ts) | Public fixture and harness exports. |
| [src/harness.ts](src/harness.ts) | API and run harness for integration tests. |
| [src/test-database.ts](src/test-database.ts) | Database selection and the `ownbot_test` guard. |
| [src/agui-fixtures.ts](src/agui-fixtures.ts) | Example AG-UI event sequences. |

Run `pnpm test` for default checks or `pnpm test:postgres` for the real database suite. Set `TEST_DATABASE_URL` only for an isolated database named `ownbot_test`. Docker suites require explicit opt-in and local images. See [Development](../../docs/development.md#test-changes) for setup and flags.

This package has no runtime service or package scripts. Keep credentials and actual user messages out of fixtures. Read stored events by `events.seq` when asserting ordering.
