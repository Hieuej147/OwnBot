CREATE TABLE "bot_memory_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"tool_call_id" text NOT NULL,
	"action" text NOT NULL,
	"memory_id" uuid NOT NULL,
	"text" text,
	"inclusion" text,
	"sets_site" boolean DEFAULT false NOT NULL,
	"site" text,
	"base_updated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "bot_memory_changes_action_check" CHECK ("bot_memory_changes"."action" in ('add', 'edit', 'forget')),
	CONSTRAINT "bot_memory_changes_inclusion_check" CHECK ("bot_memory_changes"."inclusion" is null or "bot_memory_changes"."inclusion" in ('essential', 'searchable')),
	CONSTRAINT "bot_memory_changes_text_check" CHECK ("bot_memory_changes"."text" is null or char_length("bot_memory_changes"."text") between 1 and 500)
);
--> statement-breakpoint
ALTER TABLE "bot_memory_changes" ADD CONSTRAINT "bot_memory_changes_run_fk" FOREIGN KEY ("thread_id","run_id") REFERENCES "public"."runs"("thread_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_memory_changes" ADD CONSTRAINT "bot_memory_changes_bot_scope_fk" FOREIGN KEY ("bot_id","user_id") REFERENCES "public"."bots"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "bot_memory_changes_call_unique" ON "bot_memory_changes" USING btree ("user_id","run_id","tool_call_id");--> statement-breakpoint
CREATE INDEX "bot_memory_changes_run_idx" ON "bot_memory_changes" USING btree ("run_id");