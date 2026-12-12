ALTER TABLE "schedules" DROP CONSTRAINT "schedules_thread_unique";--> statement-breakpoint
ALTER TABLE "schedules" ALTER COLUMN "next_run_at" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "routine_tasks" ADD COLUMN "model_id" text;--> statement-breakpoint
ALTER TABLE "routine_tasks" ADD COLUMN "thinking_level" text;--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "triggers" jsonb;--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "model_id" text;--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "thinking_level" text;