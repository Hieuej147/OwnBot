ALTER TABLE "bots" ADD COLUMN "thinking_level" text;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "reasoning_display" text DEFAULT 'on' NOT NULL;--> statement-breakpoint
ALTER TABLE "bots" ADD CONSTRAINT "bots_thinking_level_check" CHECK ("bots"."thinking_level" in ('none', 'minimal', 'low', 'medium', 'high', 'xhigh'));--> statement-breakpoint
ALTER TABLE "bots" ADD CONSTRAINT "bots_reasoning_display_check" CHECK ("bots"."reasoning_display" in ('on', 'off'));