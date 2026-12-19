ALTER TABLE "external_effects" ADD COLUMN "task_continue_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "requested_continue_run_id" uuid;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "requested_continue_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "requested_continue_note" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "continue_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "continue_note" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "continue_after_interruption" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "automatic_run_id" uuid;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "continuation_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "no_progress_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "continuation_pause" text;--> statement-breakpoint
ALTER TABLE "external_effects" ADD CONSTRAINT "external_effects_task_continue_check" CHECK ("external_effects"."task_continue_at" is null or "external_effects"."tool" = 'task_continue');--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_continue_request_check" CHECK (("tasks"."requested_continue_at" is null) = ("tasks"."requested_continue_run_id" is null)
    and ("tasks"."requested_continue_at" is null) = ("tasks"."requested_continue_note" is null)
    and char_length("tasks"."requested_continue_note") between 1 and 2000);--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_continue_pending_check" CHECK (("tasks"."continue_at" is null) = ("tasks"."continue_note" is null)
    and ("tasks"."continue_at" is not null or not "tasks"."continue_after_interruption")
    and ("tasks"."continue_at" is null or "tasks"."continuation_pause" is null)
    and char_length("tasks"."continue_note") between 1 and 2000);--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_continue_count_check" CHECK ("tasks"."continuation_count" between 0 and 50
    and "tasks"."no_progress_count" between 0 and 3
    and "tasks"."no_progress_count" <= "tasks"."continuation_count");--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_continue_pause_check" CHECK ("tasks"."continuation_pause" in ('limit', 'no_progress'));