CREATE TABLE "channel_memories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"channel_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"text" text NOT NULL,
	"created_by_bot_id" uuid,
	"operation_id" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "channel_memories_text_unique" UNIQUE("channel_id","text"),
	CONSTRAINT "channel_memories_operation_unique" UNIQUE("user_id","operation_id"),
	CONSTRAINT "channel_memories_text_check" CHECK (char_length("channel_memories"."text") between 1 and 500)
);
--> statement-breakpoint
ALTER TABLE "channel_memories" ADD CONSTRAINT "channel_memories_channel_scope_fk" FOREIGN KEY ("channel_id","user_id") REFERENCES "public"."channels"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_memories" ADD CONSTRAINT "channel_memories_bot_scope_fk" FOREIGN KEY ("created_by_bot_id","user_id") REFERENCES "public"."bots"("id","user_id") ON DELETE cascade ON UPDATE no action;