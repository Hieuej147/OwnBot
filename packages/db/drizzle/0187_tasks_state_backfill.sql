UPDATE "tasks" SET "state" = 'open' WHERE "state" = 'review';
--> statement-breakpoint
UPDATE "tasks" SET "state" = 'done' WHERE "state" = 'cancelled';
--> statement-breakpoint
UPDATE "task_updates" SET "kind" = 'note' WHERE "kind" = 'proposed_done';
--> statement-breakpoint
UPDATE "threads" SET "title" = "tasks"."title", "title_source" = 'user'
FROM "tasks"
WHERE "threads"."id" = "tasks"."execution_thread_id"
  AND "threads"."user_id" = "tasks"."user_id"
  AND "threads"."bot_id" = "tasks"."bot_id"
  AND "threads"."title" IS DISTINCT FROM "tasks"."title";
