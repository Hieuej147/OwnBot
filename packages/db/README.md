# OwnBot database

Postgres stores host accounts and access, chat and run history, tool policy and audit, jobs, and built-in skill metadata.

Private chats keep their read position on the thread row. Reply positions use the thread event sequence, and a separate backfill starts upgraded chats as read.

Chat uploads use artifact rows with independent version families. Admission links the files to the user message and marks them kept in the same transaction. Pending queue entries protect their uploads from deletion.

| Path | What lives there |
| --- | --- |
| [`src/schema.ts`](src/schema.ts), [`src/repos`](src/repos) | Drizzle schema and scoped repository operations. |
| [`drizzle`](drizzle) | Checked-in migrations and Drizzle metadata. |
| [`builtin-catalog`](builtin-catalog) | Built-in skills and their attributions. |

## Change a schema

Read the [database rules](AGENTS.md) for ownership and migration invariants. Run commands from the repo root.

1. Change [schema.ts](src/schema.ts). Generate SQL and metadata with `pnpm --filter @ownbot/db db:generate`. Review the output and keep generated migrations intact.
2. If existing rows need a backfill for a new constraint, first generate a compatible change such as a nullable column. Generate a separate data migration with `pnpm --filter @ownbot/db db:generate --custom --name=<name>` and write the backfill there.
3. Add the constraint to the schema and generate the final migration with `pnpm --filter @ownbot/db db:generate`. Cover upgrades from existing data as well as fresh databases.
4. Run `pnpm test:postgres` with Docker Postgres and the guarded `ownbot_test` database. See [test database setup](../../docs/development.md#test-databases).

## Connect or migrate

[`src/client.ts`](src/client.ts) opens Postgres from `DATABASE_URL`. Use the same URL on API and worker. [drizzle.config.ts](drizzle.config.ts) loads the development target for schema generation and migrations. The app requires Postgres with pgvector.

| Command | Purpose |
| --- | --- |
| `pnpm --filter @ownbot/db db:generate` | Generate schema migration SQL and metadata. |
| `pnpm --filter @ownbot/db db:migrate` | Apply migrations to the configured database. |
| `pnpm --filter @ownbot/db db:migrate:production` | Apply the checked-in migrations under a Postgres advisory lock. |

Use [Development](../../docs/development.md#change-the-database-schema) for the upgrade test workflow. See [Architecture](../../docs/overview.md#store-durable-state) for the data model.
