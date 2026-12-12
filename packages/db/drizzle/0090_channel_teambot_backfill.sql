-- G02/G03 tasks become sends of the one composer: each task's operation id, its request and the
-- bot it named. The fingerprint is the G02 assign payload, so a retry of an old assign still matches.
INSERT INTO "channel_sends" ("user_id", "channel_id", "operation_id", "fingerprint", "message_id", "routing", "created_at", "updated_at")
SELECT t."user_id", t."channel_id", t."operation_id",
       'assign:' || t."recipient_bot_id"::text || ':' || md5(m."text"),
       t."request_message_id", 'addressed', t."created_at", t."created_at"
FROM "channel_tasks" t
JOIN "channel_messages" m ON m."id" = t."request_message_id"
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- A result answers its request: the history shows it as a reply.
UPDATE "channel_messages" r SET "reply_to_message_id" = t."request_message_id"
FROM "channel_tasks" t
WHERE t."result_message_id" = r."id" AND r."reply_to_message_id" IS NULL;
