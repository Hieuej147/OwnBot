CREATE TABLE "messaging_bindings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"integration_id" uuid NOT NULL,
	"workspace_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"sender_id" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"reply_enabled" boolean NOT NULL,
	CONSTRAINT "messaging_bindings_id_user_unique" UNIQUE("id","user_id"),
	CONSTRAINT "messaging_bindings_actor_unique" UNIQUE("integration_id","workspace_id","channel_id","sender_id")
);
--> statement-breakpoint
CREATE TABLE "messaging_conversations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"integration_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"workspace_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"thread_id" uuid NOT NULL,
	CONSTRAINT "messaging_conversations_source_unique" UNIQUE("integration_id","workspace_id","channel_id","conversation_id")
);
--> statement-breakpoint
CREATE TABLE "messaging_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"inbound_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"outcome" text NOT NULL,
	"text" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_token" uuid,
	"lease_until" timestamp with time zone,
	"audit_id" uuid,
	"external_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messaging_deliveries_outcome_unique" UNIQUE("user_id","thread_id","run_id","outcome"),
	CONSTRAINT "messaging_deliveries_status_check" CHECK ("messaging_deliveries"."status" in ('pending','sending','sent','failed','uncertain','cancelled'))
);
--> statement-breakpoint
CREATE TABLE "messaging_inbound" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"integration_id" uuid NOT NULL,
	"integration_revision" integer NOT NULL,
	"binding_id" uuid NOT NULL,
	"binding_revision" integer NOT NULL,
	"provider" text NOT NULL,
	"workspace_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"sender_id" text NOT NULL,
	"event_id" text NOT NULL,
	"message_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"service_url" text,
	"routine_ids" jsonb NOT NULL,
	"thread_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messaging_inbound_id_user_unique" UNIQUE("id","user_id"),
	CONSTRAINT "messaging_inbound_event_unique" UNIQUE("integration_id","integration_revision","event_id"),
	CONSTRAINT "messaging_inbound_message_unique" UNIQUE("integration_id","integration_revision","workspace_id","channel_id","message_id"),
	CONSTRAINT "messaging_inbound_provider_check" CHECK ("messaging_inbound"."provider" in ('slack', 'teams'))
);
--> statement-breakpoint
CREATE TABLE "messaging_run_origins" (
	"user_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"inbound_id" uuid NOT NULL,
	CONSTRAINT "messaging_run_origins_user_id_thread_id_run_id_pk" PRIMARY KEY("user_id","thread_id","run_id")
);
--> statement-breakpoint
ALTER TABLE "messaging_bindings" ADD CONSTRAINT "messaging_bindings_integration_user_fk" FOREIGN KEY ("integration_id","user_id") REFERENCES "public"."bot_integrations"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messaging_conversations" ADD CONSTRAINT "messaging_conversations_integration_context_fk" FOREIGN KEY ("integration_id","user_id","bot_id") REFERENCES "public"."bot_integrations"("id","user_id","bot_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messaging_conversations" ADD CONSTRAINT "messaging_conversations_thread_context_fk" FOREIGN KEY ("thread_id","user_id","bot_id") REFERENCES "public"."threads"("id","user_id","bot_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messaging_deliveries" ADD CONSTRAINT "messaging_deliveries_inbound_user_fk" FOREIGN KEY ("inbound_id","user_id") REFERENCES "public"."messaging_inbound"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messaging_deliveries" ADD CONSTRAINT "messaging_deliveries_run_fk" FOREIGN KEY ("thread_id","run_id") REFERENCES "public"."runs"("thread_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messaging_inbound" ADD CONSTRAINT "messaging_inbound_binding_user_fk" FOREIGN KEY ("binding_id","user_id") REFERENCES "public"."messaging_bindings"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messaging_inbound" ADD CONSTRAINT "messaging_inbound_run_fk" FOREIGN KEY ("thread_id","run_id") REFERENCES "public"."runs"("thread_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messaging_run_origins" ADD CONSTRAINT "messaging_run_origins_inbound_user_fk" FOREIGN KEY ("inbound_id","user_id") REFERENCES "public"."messaging_inbound"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messaging_run_origins" ADD CONSTRAINT "messaging_run_origins_run_fk" FOREIGN KEY ("thread_id","run_id") REFERENCES "public"."runs"("thread_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "messaging_deliveries_pending_idx" ON "messaging_deliveries" USING btree ("status","available_at");