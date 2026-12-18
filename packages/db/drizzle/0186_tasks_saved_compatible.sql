ALTER TABLE "task_updates" DROP CONSTRAINT "task_updates_kind_check";--> statement-breakpoint
ALTER TABLE "tasks" DROP CONSTRAINT "tasks_state_check";--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "suggested_by_bot_id" uuid;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_suggested_by_bot_id_bots_id_fk" FOREIGN KEY ("suggested_by_bot_id") REFERENCES "public"."bots"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_updates" ADD CONSTRAINT "task_updates_kind_check" CHECK ("task_updates"."kind" in ('note', 'decision', 'reopened', 'proposed_done'));--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_state_check" CHECK ("tasks"."state" in ('saved', 'open', 'done', 'review', 'cancelled'));