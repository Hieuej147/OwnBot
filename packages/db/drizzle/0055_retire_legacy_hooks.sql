-- API and workers must be stopped during this cutover. Preserve old task/history data,
-- but give every pre-bot-webhook task a permanently revoked source (revision zero).
INSERT INTO bot_integrations (user_id, bot_id, provider, enabled, revision)
SELECT DISTINCT t.user_id, t.bot_id, 'webhook', false, 1
FROM routine_tasks t
WHERE t.untrusted_payload IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM bot_hook_deliveries d WHERE d.user_id = t.user_id AND d.task_id = t.id)
ON CONFLICT (bot_id, provider) DO NOTHING;
--> statement-breakpoint
INSERT INTO bot_hook_deliveries (user_id, integration_id, revision, fingerprint, task_id, routine_ids)
SELECT t.user_id, i.id, 0, 'legacy-task:' || t.id::text, t.id,
       CASE WHEN t.schedule_id IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(t.schedule_id::text) END
FROM routine_tasks t
INNER JOIN bot_integrations i ON i.user_id = t.user_id AND i.bot_id = t.bot_id AND i.provider = 'webhook'
WHERE t.untrusted_payload IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM bot_hook_deliveries d WHERE d.user_id = t.user_id AND d.task_id = t.id)
ON CONFLICT (user_id, task_id) DO NOTHING;
--> statement-breakpoint
-- Recover a history link only when its owned task identifies exactly one run/thread pair.
WITH targets AS (
  SELECT f.id, f.user_id, min(r.thread_id::text)::uuid AS thread_id
  FROM schedule_fires f
  INNER JOIN routine_tasks t ON t.user_id = f.user_id AND t.schedule_id = f.schedule_id
  INNER JOIN runs r ON r.task_id = t.id AND r.thread_id = t.thread_id AND r.id = f.run_id
  INNER JOIN threads th ON th.id = r.thread_id AND th.user_id = f.user_id
  WHERE f.run_thread_id IS NULL
  GROUP BY f.id, f.user_id
  HAVING count(*) = 1
)
UPDATE schedule_fires f SET run_thread_id = targets.thread_id
FROM targets WHERE f.id = targets.id AND f.user_id = targets.user_id;
--> statement-breakpoint
UPDATE schedule_fires f
SET status = 'skipped', reason = 'source_retired', lease_token = NULL, lease_until = NULL
WHERE f.kind = 'webhook' AND f.status = 'pending'
  AND EXISTS (
    SELECT 1 FROM bot_hook_deliveries d
    INNER JOIN routine_tasks t ON t.id = d.task_id AND t.user_id = d.user_id
    INNER JOIN runs r ON r.task_id = t.id AND r.thread_id = t.thread_id
    WHERE d.user_id = f.user_id AND d.revision = 0 AND t.schedule_id = f.schedule_id AND r.id = f.run_id
  );
--> statement-breakpoint
UPDATE runs r
SET stop_requested_at = coalesce(r.stop_requested_at, clock_timestamp())
FROM routine_tasks t
INNER JOIN threads th ON th.id = t.thread_id AND th.user_id = t.user_id
WHERE r.thread_id = t.thread_id AND r.task_id = t.id
  AND r.status IN ('queued', 'leased', 'running')
  AND EXISTS (SELECT 1 FROM bot_hook_deliveries d WHERE d.user_id = t.user_id AND d.task_id = t.id AND d.revision = 0);
