CREATE TABLE "routine_hook_failures" (
	"client_key" text NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "routine_hook_failures_client_key_window_start_pk" PRIMARY KEY("client_key","window_start")
);
--> statement-breakpoint
CREATE TABLE "routine_hook_nonces" (
	"user_id" uuid NOT NULL,
	"schedule_id" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"accepted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "routine_hook_nonces_schedule_id_fingerprint_pk" PRIMARY KEY("schedule_id","fingerprint")
);
--> statement-breakpoint
CREATE TABLE "routine_hook_rates" (
	"user_id" uuid NOT NULL,
	"schedule_id" uuid NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "routine_hook_rates_schedule_id_window_start_pk" PRIMARY KEY("schedule_id","window_start")
);
--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_event_type_check";--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_decided_event_check";--> statement-breakpoint
DROP INDEX "schedules_due_idx";--> statement-breakpoint
ALTER TABLE "routine_tasks" ADD COLUMN "schedule_id" uuid;--> statement-breakpoint
ALTER TABLE "routine_tasks" ADD COLUMN "untrusted_payload" jsonb;--> statement-breakpoint
ALTER TABLE "schedule_fires" ADD COLUMN "kind" text DEFAULT 'cron' NOT NULL;--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "webhook_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "webhook_secret_id" uuid;--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "webhook_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "github_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "message_provider" text;--> statement-breakpoint
ALTER TABLE "routine_hook_nonces" ADD CONSTRAINT "routine_hook_nonces_schedule_user_fk" FOREIGN KEY ("schedule_id","user_id") REFERENCES "public"."schedules"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routine_hook_rates" ADD CONSTRAINT "routine_hook_rates_schedule_user_fk" FOREIGN KEY ("schedule_id","user_id") REFERENCES "public"."schedules"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "routine_hook_failures_window_idx" ON "routine_hook_failures" USING btree ("window_start");--> statement-breakpoint
ALTER TABLE "routine_tasks" ADD CONSTRAINT "routine_tasks_schedule_user_fk" FOREIGN KEY ("schedule_id","user_id") REFERENCES "public"."schedules"("id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedules" ADD CONSTRAINT "schedules_hook_secret_user_fk" FOREIGN KEY ("webhook_secret_id","user_id") REFERENCES "public"."secrets"("id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "background_jobs_user_finished_idx" ON "background_jobs" USING btree ("user_id","finished_at");--> statement-breakpoint
CREATE INDEX "schedule_fires_user_status_lease_idx" ON "schedule_fires" USING btree ("user_id","status","lease_until");--> statement-breakpoint
CREATE INDEX "schedules_due_idx" ON "schedules" USING btree ("user_id","enabled","next_run_at");--> statement-breakpoint
ALTER TABLE "schedules" ADD CONSTRAINT "schedules_hook_secret_unique" UNIQUE("webhook_secret_id","user_id");--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_event_type_check" CHECK ("audit_events"."event_type" in ('action.decided', 'action.failed', 'action.approved', 'action.rejected', 'secret.changed', 'mcp.connection_tested', 'composio.connection_changed', 'routine.webhook_received'));--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_decided_event_check" CHECK (("audit_events"."event_type" in ('action.decided', 'secret.changed', 'mcp.connection_tested', 'composio.connection_changed', 'routine.webhook_received')) = ("audit_events"."decided_event_id" is null));--> statement-breakpoint
ALTER TABLE "routine_tasks" ADD CONSTRAINT "routine_tasks_untrusted_payload_size_check" CHECK ("routine_tasks"."untrusted_payload" is null or octet_length("routine_tasks"."untrusted_payload"::text) <= 98304);--> statement-breakpoint
ALTER TABLE "schedule_fires" ADD CONSTRAINT "schedule_fires_kind_check" CHECK ("schedule_fires"."kind" in ('cron', 'once', 'webhook'));