# Database rules

- Scope queries on threads and messages by `user_id`. Check ownership before using a client-supplied ID. Preserve transaction boundaries and read events in sequence order.
- Change [schema.ts](src/schema.ts) and generate schema migrations with Drizzle Kit. Keep generated schema SQL and metadata intact. Use a separate custom migration for data changes.
- When existing rows need a new constraint, add a nullable field, backfill it, then generate the constraint migration. Test the upgrade with existing data.
- Run database tests only against the guarded `ownbot_test` database. Keep the database name guard and `TEST_DATABASE_URL` separate from app settings.

Read the [schema change workflow](README.md#change-a-schema) for the migration sequence. From the repo root, run `pnpm test:postgres` with Docker after a schema or persistence change.
