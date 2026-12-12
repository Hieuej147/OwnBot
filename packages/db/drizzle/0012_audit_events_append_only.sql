-- Custom SQL migration file, put your code below! --
-- The audit trail is append-only, enforced in the database: the application is not the only thing
-- that can reach this table. Every UPDATE and DELETE (row-level trigger) and every TRUNCATE
-- (statement-level: a row-level trigger never fires on TRUNCATE) is refused, in every session.
-- No retention window yet; a later migration can CREATE OR REPLACE the function to add one.
-- DROP TABLE / DROP DATABASE are not affected (test databases are dropped and recreated).
-- audit_events has no foreign keys to other tables, so no cascade from users, bots or threads can
-- reach it. The table is empty when this runs (created in 0011), so no data is affected.
CREATE FUNCTION audit_events_refuse_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only: % refused', TG_OP;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER audit_events_append_only
BEFORE UPDATE OR DELETE ON audit_events
FOR EACH ROW
EXECUTE FUNCTION audit_events_refuse_mutation();
--> statement-breakpoint
CREATE TRIGGER audit_events_no_truncate
BEFORE TRUNCATE ON audit_events
FOR EACH STATEMENT
EXECUTE FUNCTION audit_events_refuse_mutation();
