-- The group composer offers Continue, Reassign and Cancel for stopped or failed tasks awaiting a decision.
-- Tasks that ended before this version were never offered that choice, so each one is settled as
-- it ended; only work that stops from now on shows.
UPDATE channel_tasks SET settled_at = updated_at WHERE status NOT IN ('queued', 'admitted') AND settled_at IS NULL;
