CREATE TABLE "bot_memories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"text" text NOT NULL,
	"origin" text NOT NULL,
	"inclusion" text NOT NULL,
	"user_controlled" boolean DEFAULT false NOT NULL,
	"site" text,
	"source_thread_id" uuid,
	"source_run_id" uuid,
	"source_tool_call_id" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "bot_memories_text_check" CHECK (char_length("bot_memories"."text") between 1 and 500),
	CONSTRAINT "bot_memories_origin_check" CHECK ("bot_memories"."origin" in ('manual', 'automatic', 'review')),
	CONSTRAINT "bot_memories_inclusion_check" CHECK ("bot_memories"."inclusion" in ('essential', 'searchable')),
	CONSTRAINT "bot_memories_site_check" CHECK ("bot_memories"."site" is null or char_length("bot_memories"."site") between 1 and 253)
);
--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "memory_limit" integer DEFAULT 64 NOT NULL;--> statement-breakpoint
ALTER TABLE "bot_memories" ADD CONSTRAINT "bot_memories_bot_scope_fk" FOREIGN KEY ("bot_id","user_id") REFERENCES "public"."bots"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "bot_memories_text_unique" ON "bot_memories" USING btree ("bot_id",lower("text"));--> statement-breakpoint
CREATE INDEX "bot_memories_bot_idx" ON "bot_memories" USING btree ("user_id","bot_id","site");--> statement-breakpoint
CREATE INDEX "bot_memories_search_idx" ON "bot_memories" USING gin (to_tsvector('simple'::regconfig, normalize("text", NFC)));--> statement-breakpoint
ALTER TABLE "bots" ADD CONSTRAINT "bots_memory_limit_check" CHECK ("bots"."memory_limit" between 16 and 200);