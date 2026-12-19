ALTER TABLE "task_updates" DROP CONSTRAINT "task_updates_kind_check";--> statement-breakpoint
ALTER TABLE "tasks" DROP CONSTRAINT "tasks_state_check";--> statement-breakpoint
ALTER TABLE "task_updates" ADD CONSTRAINT "task_updates_kind_check" CHECK ("task_updates"."kind" in ('note', 'decision', 'reopened'));--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_state_check" CHECK ("tasks"."state" in ('saved', 'open', 'done'));