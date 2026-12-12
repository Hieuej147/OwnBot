-- Custom SQL migration file, put your code below! --
CREATE OR REPLACE FUNCTION public.audit_events_refuse_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  cutoff timestamptz;
BEGIN
  -- The maintenance view's INSTEAD OF trigger is the outer trigger. Direct DELETE
  -- has depth one, even in a session that manually set the custom setting.
  IF TG_OP = 'DELETE' AND pg_trigger_depth() = 2 THEN
    cutoff := nullif(current_setting('ownbot.audit_retention_cutoff', true), '')::timestamptz;
    IF cutoff <= statement_timestamp() - interval '24 hours' AND OLD.created_at < cutoff THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'audit_events is append-only: % refused', TG_OP;
END;
$$;
--> statement-breakpoint
CREATE VIEW public.audit_event_retention AS
SELECT NULL::integer AS retention_days, NULL::integer AS count, NULL::timestamptz AS cutoff
WHERE false;
--> statement-breakpoint
CREATE FUNCTION public.purge_expired_audit_events()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  cutoff timestamptz;
  deleted integer;
BEGIN
  IF NEW.retention_days IS NULL OR NEW.retention_days NOT BETWEEN 1 AND 36500 THEN
    RAISE EXCEPTION 'audit retention must be between 1 and 36500 days';
  END IF;

  cutoff := statement_timestamp() - NEW.retention_days * interval '24 hours';
  -- A SET clause on the function would need a superuser; production migrates as the database owner.
  PERFORM set_config('ownbot.audit_retention_cutoff', cutoff::text, true);
  WITH batch AS (
    SELECT event.id
    FROM public.audit_events AS event
    WHERE event.created_at < cutoff
      -- Delete the referencing row first, in an earlier batch. A recent outcome can keep
      -- its expired decision for as long as the outcome itself remains in retention.
      AND NOT EXISTS (
        SELECT 1 FROM public.audit_events AS outcome WHERE outcome.decided_event_id = event.id
      )
      -- A live run may still need its audit rows to record an approval or another outcome.
      AND NOT EXISTS (
        SELECT 1 FROM public.runs AS run
        WHERE run.thread_id = event.thread_id AND run.id = event.run_id
          AND run.finished_at IS NULL
      )
    ORDER BY event.created_at, event.id
    LIMIT 500
    FOR UPDATE OF event SKIP LOCKED
  )
  DELETE FROM public.audit_events AS event USING batch WHERE event.id = batch.id;
  GET DIAGNOSTICS deleted = ROW_COUNT;
  PERFORM set_config('ownbot.audit_retention_cutoff', '', true);
  NEW.count := deleted;
  NEW.cutoff := cutoff;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER audit_event_retention_purge
INSTEAD OF INSERT ON public.audit_event_retention
FOR EACH ROW EXECUTE FUNCTION public.purge_expired_audit_events();
