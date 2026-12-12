-- Custom SQL migration file, put your code below! --
INSERT INTO job_outbox (user_id, key, operation, job, available_at)
SELECT user_id, user_id::text || ':bot.delivery:' || id::text, 'enqueue',
  jsonb_build_object('name', 'bot.delivery', 'payload', jsonb_build_object('userId', user_id, 'deliveryId', id)),
  created_at
FROM bot_deliveries
WHERE status = 'queued'
ON CONFLICT (user_id, key) DO NOTHING;
