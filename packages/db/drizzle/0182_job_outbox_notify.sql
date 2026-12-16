CREATE FUNCTION public.notify_job_outbox_revision() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.revision = OLD.revision THEN
      RETURN NULL;
    END IF;
  END IF;
  PERFORM pg_catalog.pg_notify('ownbot_job_outbox', '');
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER job_outbox_notify_revision
AFTER INSERT OR UPDATE OF revision ON public.job_outbox
FOR EACH ROW EXECUTE FUNCTION public.notify_job_outbox_revision();
