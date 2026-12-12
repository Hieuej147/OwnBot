-- Custom SQL migration file, put your code below! ---- Settle every run still 'running' before runs_one_running_per_thread (0017) is created: a
-- running run here was cut off when its server process stopped (the server migrates before it
-- serves). The same settlement as the startup sweep (settleRunningRuns + settleOrphanedRuns):
--   runs.status        = 'failed', finished_at = now();
--   one RUN_ERROR row per run, payload {type, message, code: "interrupted"} with the fixed
--   INTERRUPTED_RUN_ERROR_MESSAGE of @ownbot/contracts, seq after the thread's last
--   (several runs of one thread in (created_at, id) order), created_at = finished_at.
-- Open streams are not closed: RUN_ERROR may end a run at any point (@ag-ui/client verify).
-- Idempotent: a second run finds no running run and changes nothing.
-- One statement: the max(seq) subquery reads the snapshot before the insert.
WITH settled AS (
  UPDATE runs
  SET status = 'failed', finished_at = now()
  WHERE status = 'running'
  RETURNING thread_id, id, created_at, finished_at
),
numbered AS (
  SELECT s.thread_id, s.id, s.finished_at,
         row_number() OVER (PARTITION BY s.thread_id ORDER BY s.created_at, s.id) AS n
  FROM settled s
)
INSERT INTO events (thread_id, run_id, type, payload, seq, created_at)
SELECT n.thread_id,
       n.id,
       'RUN_ERROR',
       jsonb_build_object(
         'type', 'RUN_ERROR',
         'message', 'The run was interrupted because the server stopped.',
         'code', 'interrupted'
       ),
       coalesce((SELECT max(e.seq) FROM events e WHERE e.thread_id = n.thread_id), 0) + n.n,
       n.finished_at
FROM numbered n;
