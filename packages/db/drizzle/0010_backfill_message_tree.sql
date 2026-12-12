-- Custom SQL migration file, put your code below! --
-- Backfill the message tree of threads written before the server maintained it.
-- Only threads where no message has a parent_id yet are touched; a thread that already has a tree
-- (written by the new executor, or branched later) is left as it is. Within such a thread:
--   messages.parent_id        = the previous message in (created_at, id) order, the order
--                               loadMessages reads and the web client chained linearly;
--   threads.head_message_id   = the last message in that order.
-- UPDATE only: no row is deleted, so message_reactions (ON DELETE CASCADE) are safe. Rows already
-- holding the right value are not rewritten, so a second run updates nothing.
-- One statement: every CTE reads the same snapshot, so "threads without a tree" is decided before
-- the parent_id update; a data-modifying CTE always runs to completion.
WITH untouched AS (
  SELECT t.id
  FROM threads t
  WHERE NOT EXISTS (
    SELECT 1 FROM messages m WHERE m.thread_id = t.id AND m.parent_id IS NOT NULL
  )
),
ordered AS (
  SELECT m.thread_id, m.id,
         lag(m.id) OVER (PARTITION BY m.thread_id ORDER BY m.created_at, m.id) AS prev_id
  FROM messages m
  JOIN untouched u ON u.id = m.thread_id
),
chained AS (
  UPDATE messages m
  SET parent_id = o.prev_id
  FROM ordered o
  WHERE m.thread_id = o.thread_id AND m.id = o.id AND o.prev_id IS NOT NULL
  RETURNING m.thread_id
),
last_message AS (
  SELECT DISTINCT ON (m.thread_id) m.thread_id, m.id
  FROM messages m
  JOIN untouched u ON u.id = m.thread_id
  ORDER BY m.thread_id, m.created_at DESC, m.id DESC
)
UPDATE threads t
SET head_message_id = l.id
FROM last_message l
WHERE t.id = l.thread_id AND t.head_message_id IS DISTINCT FROM l.id;
