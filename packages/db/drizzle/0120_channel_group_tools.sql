ALTER TABLE "channel_tasks" DROP CONSTRAINT "channel_tasks_kind_check";--> statement-breakpoint
ALTER TABLE "channel_tasks" DROP CONSTRAINT "channel_tasks_status_check";--> statement-breakpoint
ALTER TABLE "channel_tasks" DROP CONSTRAINT "channel_tasks_discard_reason_check";--> statement-breakpoint
ALTER TABLE "channel_tasks" DROP CONSTRAINT "channel_tasks_state_check";--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD COLUMN "assignment_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD COLUMN "pending_transfer" jsonb;--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD CONSTRAINT "channel_tasks_assignment_count_check" CHECK ("channel_tasks"."assignment_count" >= 0);--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD CONSTRAINT "channel_tasks_kind_check" CHECK ("channel_tasks"."kind" in ('request', 'subtask', 'continuation', 'reply'));--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD CONSTRAINT "channel_tasks_status_check" CHECK ("channel_tasks"."status" in ('queued', 'admitted', 'completed', 'failed', 'cancelled', 'discarded', 'paused'));--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD CONSTRAINT "channel_tasks_discard_reason_check" CHECK ("channel_tasks"."discard_reason" is null or "channel_tasks"."discard_reason" in ('recipient_unavailable', 'result_unwritable', 'stopped', 'channel_archived', 'assignment_limit'));--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD CONSTRAINT "channel_tasks_state_check" CHECK (
    ("channel_tasks"."status" = 'queued' and "channel_tasks"."run_id" is null and "channel_tasks"."discard_reason" is null and "channel_tasks"."result_message_id" is null) or
    ("channel_tasks"."status" = 'discarded' and "channel_tasks"."discard_reason" in ('recipient_unavailable', 'stopped', 'channel_archived') and "channel_tasks"."run_id" is null and "channel_tasks"."result_message_id" is null) or
    ("channel_tasks"."status" = 'admitted' and "channel_tasks"."execution_thread_id" is not null and "channel_tasks"."run_id" is not null and "channel_tasks"."discard_reason" is null) or
    ("channel_tasks"."status" = 'paused' and "channel_tasks"."discard_reason" = 'assignment_limit' and "channel_tasks"."result_message_id" is null) or
    ("channel_tasks"."status" = 'cancelled' and "channel_tasks"."execution_thread_id" is not null and "channel_tasks"."run_id" is not null and "channel_tasks"."result_message_id" is null and "channel_tasks"."discard_reason" is null) or
    ("channel_tasks"."status" in ('completed', 'failed', 'cancelled') and "channel_tasks"."execution_thread_id" is not null and "channel_tasks"."run_id" is not null and
      (("channel_tasks"."result_message_id" is not null and "channel_tasks"."discard_reason" is null) or ("channel_tasks"."result_message_id" is null and "channel_tasks"."discard_reason" = 'result_unwritable'))));