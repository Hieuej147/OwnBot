-- Custom SQL migration file, put your code below! --
-- The event log is written once: rows are only inserted (insertEvents, and 0016's settle rows).
-- Every UPDATE is refused, in every session. DELETE stays allowed: deleting a thread cascades to
-- its events (events_thread_id_threads_id_fk ON DELETE cascade). No existing row is changed.
CREATE FUNCTION events_refuse_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'events rows are never updated: % refused', TG_OP;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER events_no_update
BEFORE UPDATE ON events
FOR EACH ROW
EXECUTE FUNCTION events_refuse_update();
