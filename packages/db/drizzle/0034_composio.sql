CREATE TABLE "bot_composio_toolkits" (
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"allow_all_tools" boolean DEFAULT false NOT NULL,
	"allowed_tools" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bot_composio_toolkits_bot_id_connection_id_pk" PRIMARY KEY("bot_id","connection_id")
);
--> statement-breakpoint
CREATE TABLE "composio_connect_states" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"state_hash" text NOT NULL,
	"toolkit" text NOT NULL,
	"redirect_url" text,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "composio_connect_states_state_hash_unique" UNIQUE("state_hash")
);
--> statement-breakpoint
CREATE TABLE "composio_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"toolkit" text NOT NULL,
	"connected_account_id" text,
	"status" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "composio_connections_user_id_toolkit_unique" UNIQUE("user_id","toolkit"),
	CONSTRAINT "composio_connections_id_user_id_unique" UNIQUE("id","user_id"),
	CONSTRAINT "composio_connections_status_check" CHECK ("composio_connections"."status" in ('active', 'revoked')),
	CONSTRAINT "composio_connections_active_account_check" CHECK ("composio_connections"."status" <> 'active' or "composio_connections"."connected_account_id" is not null),
	CONSTRAINT "composio_connections_revision_check" CHECK ("composio_connections"."revision" >= 1)
);
--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_event_type_check";--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_decided_event_check";--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_bot_check";--> statement-breakpoint
ALTER TABLE "run_interrupts" ADD COLUMN "original_tool_name" text;--> statement-breakpoint
ALTER TABLE "bot_composio_toolkits" ADD CONSTRAINT "bot_composio_toolkits_bot_id_user_id_fk" FOREIGN KEY ("bot_id","user_id") REFERENCES "public"."bots"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_composio_toolkits" ADD CONSTRAINT "bot_composio_toolkits_connection_id_user_id_fk" FOREIGN KEY ("connection_id","user_id") REFERENCES "public"."composio_connections"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "composio_connect_states" ADD CONSTRAINT "composio_connect_states_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "composio_connections" ADD CONSTRAINT "composio_connections_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bot_composio_toolkits_connection_id_idx" ON "bot_composio_toolkits" USING btree ("connection_id");--> statement-breakpoint
CREATE INDEX "composio_connect_states_user_id_idx" ON "composio_connect_states" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_event_type_check" CHECK ("audit_events"."event_type" in ('action.decided', 'action.failed', 'action.approved', 'action.rejected', 'secret.changed', 'mcp.connection_tested', 'composio.connection_changed'));--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_decided_event_check" CHECK (("audit_events"."event_type" in ('action.decided', 'secret.changed', 'mcp.connection_tested', 'composio.connection_changed')) = ("audit_events"."decided_event_id" is null));--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_bot_check" CHECK ("audit_events"."bot_id" is not null or "audit_events"."event_type" in ('secret.changed', 'mcp.connection_tested', 'composio.connection_changed'));