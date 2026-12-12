-- Stop the old single-process API before migrating. The worker conservatively repairs these
-- expired executions; API restarts never sweep live worker leases.
UPDATE runs
SET lease_owner = '00000000-0000-4000-8000-000000000050',
    lease_until = clock_timestamp() - interval '1 second',
    lease_fence = greatest(lease_fence, 1)
WHERE status = 'running' AND lease_owner IS NULL;
--> statement-breakpoint
-- Keep cancellation records for old keys that omit the thread ID so published jobs are drained.
INSERT INTO job_outbox (user_id, key, operation, job, revision, available_at, max_attempts)
SELECT user_id,
       user_id::text || ':run.continue:' || lower(job->'payload'->>'threadId') || ':' || lower(job->'payload'->>'runId'),
       operation, job, revision + 1, available_at, max_attempts
FROM job_outbox
WHERE job->>'name' = 'run.continue'
  AND key = user_id::text || ':run.continue:' || lower(job->'payload'->>'runId')
ON CONFLICT (user_id, key) DO NOTHING;
--> statement-breakpoint
UPDATE job_outbox
SET operation = 'cancel', revision = revision + 1, updated_at = clock_timestamp()
WHERE job->>'name' = 'run.continue'
  AND key = user_id::text || ':run.continue:' || lower(job->'payload'->>'runId');
