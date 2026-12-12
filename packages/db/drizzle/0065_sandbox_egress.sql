CREATE TABLE "bot_sandbox_egress" (
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"hosts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bot_sandbox_egress_pk" PRIMARY KEY("user_id","bot_id"),
	CONSTRAINT "bot_sandbox_egress_revision_check" CHECK ("bot_sandbox_egress"."revision" >= 1),
	CONSTRAINT "bot_sandbox_egress_hosts_check" CHECK (jsonb_typeof("bot_sandbox_egress"."hosts") = 'array' and jsonb_array_length("bot_sandbox_egress"."hosts") <= 128)
);
--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_event_type_check";--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_decided_event_check";--> statement-breakpoint
ALTER TABLE "bot_sandbox_egress" ADD CONSTRAINT "bot_sandbox_egress_bot_id_user_id_fk" FOREIGN KEY ("bot_id","user_id") REFERENCES "public"."bots"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_event_type_check" CHECK ("audit_events"."event_type" in ('action.decided', 'action.failed', 'action.approved', 'action.rejected', 'secret.changed', 'mcp.connection_tested', 'composio.connection_changed', 'routine.webhook_received', 'sandbox.egress_changed'));--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_decided_event_check" CHECK (("audit_events"."event_type" in ('action.decided', 'secret.changed', 'mcp.connection_tested', 'composio.connection_changed', 'routine.webhook_received', 'sandbox.egress_changed')) = ("audit_events"."decided_event_id" is null));