-- Capture the original run scope before changing routine targets.
CREATE TEMP TABLE moved_task_routines ON COMMIT DROP AS
SELECT s.id, s.user_id, s.bot_id, s.thread_id AS old_thread_id,
       COALESCE(origin.id, gen_random_uuid()) AS new_thread_id,
       origin.id IS NULL AS needs_thread
FROM schedules s
JOIN tasks t ON t.execution_thread_id = s.thread_id AND t.user_id = s.user_id
LEFT JOIN threads origin ON origin.id = t.origin_thread_id AND origin.user_id = s.user_id
  AND origin.bot_id = s.bot_id AND origin.archived_at IS NULL;
--> statement-breakpoint
INSERT INTO threads (id, user_id, bot_id)
SELECT new_thread_id, user_id, bot_id FROM moved_task_routines WHERE needs_thread;
--> statement-breakpoint
UPDATE schedule_fires f
SET run_thread_id = m.old_thread_id
FROM moved_task_routines m, runs r
WHERE f.schedule_id = m.id AND f.user_id = m.user_id AND f.run_thread_id IS NULL
  AND r.thread_id = m.old_thread_id AND r.id = f.run_id;
--> statement-breakpoint
UPDATE schedule_fires f
SET status = 'started', lease_until = NULL, lease_token = NULL
FROM moved_task_routines m, runs r
WHERE f.schedule_id = m.id AND f.user_id = m.user_id AND f.status = 'pending'
  AND r.thread_id = f.run_thread_id AND r.id = f.run_id
  AND (r.status <> 'queued' OR r.lease_fence > 0);
--> statement-breakpoint
WITH skipped AS (
  UPDATE schedule_fires f
  SET status = 'skipped', reason = 'task_thread_retargeted', lease_until = NULL, lease_token = NULL
  FROM moved_task_routines m
  WHERE f.schedule_id = m.id AND f.user_id = m.user_id AND f.status = 'pending'
  RETURNING f.run_thread_id, f.run_id, f.user_id
), cancelled AS (
  UPDATE runs r SET status = 'cancelled', finished_at = transaction_timestamp()
  FROM skipped s WHERE r.thread_id = s.run_thread_id AND r.id = s.run_id AND r.status = 'queued'
  RETURNING r.thread_id, r.task_id
), finished_jobs AS (
  UPDATE background_jobs b SET finished_at = transaction_timestamp(), lease_until = NULL, lease_token = NULL
  FROM skipped s WHERE b.user_id = s.user_id AND b.thread_id = s.run_thread_id AND b.run_id = s.run_id
)
UPDATE routine_tasks t SET status = 'finished'
FROM cancelled c WHERE t.id = c.task_id AND t.thread_id = c.thread_id;
--> statement-breakpoint
UPDATE schedules s
SET thread_id = m.new_thread_id, updated_at = transaction_timestamp(),
    enabled = s.enabled AND NOT (
      s.next_run_at IS NULL AND NOT s.webhook_enabled AND NOT s.github_enabled AND s.message_provider IS NULL
      AND EXISTS (SELECT 1 FROM schedule_fires f WHERE f.schedule_id = s.id AND f.user_id = s.user_id
        AND f.status = 'skipped' AND f.reason = 'task_thread_retargeted')
    )
FROM moved_task_routines m WHERE s.id = m.id AND s.user_id = m.user_id;
--> statement-breakpoint
DELETE FROM bot_waits w USING tasks t
WHERE w.user_id = t.user_id AND w.request_thread_id = t.execution_thread_id;
