CREATE TABLE "bot_hook_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"integration_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"fingerprint" text NOT NULL,
	"task_id" uuid,
	"routine_ids" jsonb NOT NULL,
	"accepted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bot_hook_delivery_dedup" UNIQUE("integration_id","revision","fingerprint")
);
--> statement-breakpoint
CREATE TABLE "bot_hook_rates" (
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "bot_hook_rates_bot_id_window_start_pk" PRIMARY KEY("bot_id","window_start")
);
--> statement-breakpoint
CREATE TABLE "bot_integrations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"secret_id" uuid,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "bot_integrations_id_user_unique" UNIQUE("id","user_id"),
	CONSTRAINT "bot_integrations_bot_provider_unique" UNIQUE("bot_id","provider"),
	CONSTRAINT "bot_integrations_provider_check" CHECK ("bot_integrations"."provider" in ('webhook', 'github'))
);
--> statement-breakpoint
ALTER TABLE "routine_hook_nonces" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "routine_hook_rates" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "routine_hook_nonces" CASCADE;--> statement-breakpoint
DROP TABLE "routine_hook_rates" CASCADE;--> statement-breakpoint
ALTER TABLE "schedules" DROP CONSTRAINT "schedules_hook_secret_unique";--> statement-breakpoint
ALTER TABLE "schedules" DROP CONSTRAINT "schedules_hook_secret_user_fk";
--> statement-breakpoint
ALTER TABLE "schedule_fires" ADD COLUMN "run_thread_id" uuid;--> statement-breakpoint
ALTER TABLE "bot_hook_deliveries" ADD CONSTRAINT "bot_hook_delivery_integration_user_fk" FOREIGN KEY ("integration_id","user_id") REFERENCES "public"."bot_integrations"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_hook_rates" ADD CONSTRAINT "bot_hook_rates_bot_user_fk" FOREIGN KEY ("bot_id","user_id") REFERENCES "public"."bots"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_integrations" ADD CONSTRAINT "bot_integrations_bot_user_fk" FOREIGN KEY ("bot_id","user_id") REFERENCES "public"."bots"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_integrations" ADD CONSTRAINT "bot_integrations_secret_user_fk" FOREIGN KEY ("secret_id","user_id") REFERENCES "public"."secrets"("id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bot_hook_delivery_user_task_idx" ON "bot_hook_deliveries" USING btree ("user_id","task_id");--> statement-breakpoint
ALTER TABLE "schedule_fires" ADD CONSTRAINT "schedule_fires_run_fk" FOREIGN KEY ("run_thread_id","run_id") REFERENCES "public"."runs"("thread_id","id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedules" DROP COLUMN "webhook_secret_id";--> statement-breakpoint
ALTER TABLE "schedules" DROP COLUMN "webhook_revision";