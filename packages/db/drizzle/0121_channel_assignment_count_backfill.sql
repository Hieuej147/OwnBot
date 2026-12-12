-- Each root task starts with the subtasks its tree already gave, as the old tree-size cap counted them.
WITH RECURSIVE tree AS (
  SELECT id AS root_id, id, kind FROM channel_tasks WHERE parent_task_id IS NULL
  UNION ALL
  SELECT tree.root_id, child.id, child.kind FROM channel_tasks child JOIN tree ON child.parent_task_id = tree.id
)
UPDATE channel_tasks SET assignment_count = counted.total
FROM (SELECT root_id, count(*)::int AS total FROM tree WHERE kind = 'subtask' GROUP BY root_id) counted
WHERE channel_tasks.id = counted.root_id;
