-- Legacy bot handoffs stored the call's effect ID in the send operation ID.
UPDATE channel_sends AS send
SET root_initiator = CASE WHEN EXISTS (
  SELECT 1
  FROM external_effects AS effect
  JOIN threads AS thread ON thread.id = effect.thread_id AND thread.user_id = effect.user_id
  JOIN runs AS run ON run.thread_id = thread.id AND run.id = coalesce(effect.executed_run_id, effect.run_id)
  WHERE effect.user_id = send.user_id
    AND effect.tool = 'send_to_channel'
    AND effect.id::text = substring(send.operation_id FROM 9)
    AND send.operation_id LIKE 'handoff:%'
    AND run.initiator = 'routine'
) THEN 'routine' ELSE 'bot' END
FROM channel_messages AS message
WHERE message.id = send.message_id AND message.channel_id = send.channel_id AND message.user_id = send.user_id
  AND message.author_kind = 'bot';
--> statement-breakpoint
WITH RECURSIVE origins AS (
  SELECT task.id, task.channel_id, task.user_id,
    coalesce(send.root_initiator, CASE WHEN message.author_kind = 'bot' THEN 'bot' ELSE 'person' END) AS initiator
  FROM channel_tasks AS task
  JOIN channel_messages AS message
    ON message.id = task.request_message_id AND message.channel_id = task.channel_id AND message.user_id = task.user_id
  LEFT JOIN channel_sends AS send
    ON send.message_id = message.id AND send.channel_id = message.channel_id AND send.user_id = message.user_id
  WHERE task.parent_task_id IS NULL
  UNION ALL
  SELECT child.id, child.channel_id, child.user_id, parent.initiator
  FROM channel_tasks AS child
  JOIN origins AS parent ON child.parent_task_id = parent.id AND child.channel_id = parent.channel_id AND child.user_id = parent.user_id
)
UPDATE channel_tasks AS task
SET root_initiator = origins.initiator
FROM origins
WHERE task.id = origins.id AND task.channel_id = origins.channel_id AND task.user_id = origins.user_id
  AND task.root_initiator IS DISTINCT FROM origins.initiator;
--> statement-breakpoint
UPDATE runs AS run
SET initiator = task.root_initiator,
    execution_intent = jsonb_set(run.execution_intent, '{initiator}', to_jsonb(task.root_initiator))
FROM channel_tasks AS task
JOIN threads AS thread ON thread.id = task.execution_thread_id AND thread.user_id = task.user_id
WHERE run.thread_id = thread.id AND run.id = task.run_id
  AND run.status IN ('queued', 'leased', 'running')
  AND run.initiator IS DISTINCT FROM task.root_initiator;
