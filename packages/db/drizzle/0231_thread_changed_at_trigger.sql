-- Existing chats changed last when they were last active.
UPDATE public.threads SET changed_at = updated_at;
--> statement-breakpoint
-- Any write to a field of the chat list record moves the chat's sync time, so incremental sync sees it.
CREATE FUNCTION public.touch_thread_changed_at() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  NEW.changed_at := pg_catalog.clock_timestamp();
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER threads_changed_at
BEFORE UPDATE OF title, updated_at, archived_at, read_seq, reply_seq, manual_unread_seq, reset_seq ON public.threads
FOR EACH ROW EXECUTE FUNCTION public.touch_thread_changed_at();
