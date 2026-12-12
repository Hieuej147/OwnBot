CREATE TABLE "secret_key_canary" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"ciphertext" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "secret_key_canary_single_row_check" CHECK ("secret_key_canary"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "secrets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"ciphertext" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "secrets_id_user_id_unique" UNIQUE("id","user_id"),
	CONSTRAINT "secrets_user_id_name_unique" UNIQUE("user_id","name")
);
--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_event_type_check";--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_decision_source_check";--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_decided_event_check";--> statement-breakpoint
ALTER TABLE "audit_events" ALTER COLUMN "bot_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "mcp_servers" ADD COLUMN "secret_id" uuid;--> statement-breakpoint
ALTER TABLE "mcp_servers" ADD COLUMN "secret_header" text;--> statement-breakpoint
ALTER TABLE "secrets" ADD CONSTRAINT "secrets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_servers" ADD CONSTRAINT "mcp_servers_secret_id_user_id_fk" FOREIGN KEY ("secret_id","user_id") REFERENCES "public"."secrets"("id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mcp_servers_secret_id_idx" ON "mcp_servers" USING btree ("secret_id");--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_bot_check" CHECK ("audit_events"."bot_id" is not null or "audit_events"."event_type" = 'secret.changed');--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_event_type_check" CHECK ("audit_events"."event_type" in ('action.decided', 'action.failed', 'action.approved', 'action.rejected', 'secret.changed'));--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_decision_source_check" CHECK ("audit_events"."decision_source" in ('deny', 'ask', 'allow', 'default', 'no_policy', 'unknown_tool', 'approval', 'user_request'));--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_decided_event_check" CHECK (("audit_events"."event_type" in ('action.decided', 'secret.changed')) = ("audit_events"."decided_event_id" is null));--> statement-breakpoint
ALTER TABLE "mcp_servers" ADD CONSTRAINT "mcp_servers_secret_pair_check" CHECK (("mcp_servers"."secret_id" is null) = ("mcp_servers"."secret_header" is null));