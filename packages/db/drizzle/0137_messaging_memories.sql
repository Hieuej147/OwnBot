CREATE TABLE "messaging_memories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"binding_id" uuid NOT NULL,
	"text" text NOT NULL,
	"operation_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messaging_memories_text_unique" UNIQUE("user_id","binding_id","text"),
	CONSTRAINT "messaging_memories_operation_unique" UNIQUE("user_id","binding_id","operation_id"),
	CONSTRAINT "messaging_memories_text_check" CHECK (btrim("messaging_memories"."text") <> '' and char_length("messaging_memories"."text") <= 500)
);
--> statement-breakpoint
ALTER TABLE "messaging_conversations" DROP CONSTRAINT "messaging_conversations_source_unique";--> statement-breakpoint
ALTER TABLE "messaging_conversations" ADD COLUMN "binding_id" uuid;--> statement-breakpoint
ALTER TABLE "messaging_inbound" ADD COLUMN "conversation_kind" text;--> statement-breakpoint
ALTER TABLE "messaging_memories" ADD CONSTRAINT "messaging_memories_binding_user_fk" FOREIGN KEY ("binding_id","user_id") REFERENCES "public"."messaging_bindings"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messaging_conversations" ADD CONSTRAINT "messaging_conversations_binding_user_fk" FOREIGN KEY ("binding_id","user_id") REFERENCES "public"."messaging_bindings"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messaging_conversations" ADD CONSTRAINT "messaging_conversations_source_unique" UNIQUE NULLS NOT DISTINCT("integration_id","workspace_id","channel_id","conversation_id","binding_id");--> statement-breakpoint
ALTER TABLE "messaging_inbound" ADD CONSTRAINT "messaging_inbound_conversation_kind_check" CHECK ("messaging_inbound"."conversation_kind" in ('channel', 'direct', 'unknown'));