CREATE TABLE "routine_notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"outcome" text NOT NULL,
	"title" text NOT NULL,
	"read" boolean DEFAULT false NOT NULL,
	"external_skipped" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "routine_notifications_run_outcome_unique" UNIQUE("user_id","thread_id","run_id","outcome")
);
--> statement-breakpoint
CREATE TABLE "worker_heartbeats" (
	"id" uuid PRIMARY KEY NOT NULL,
	"ready" boolean NOT NULL,
	"heartbeat_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "messaging_deliveries" DROP CONSTRAINT "messaging_deliveries_outcome_unique";--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "notify" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "notify_after" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "notification_binding_ids" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "routine_notifications" ADD CONSTRAINT "routine_notifications_thread_context_fk" FOREIGN KEY ("thread_id","user_id","bot_id") REFERENCES "public"."threads"("id","user_id","bot_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routine_notifications" ADD CONSTRAINT "routine_notifications_run_fk" FOREIGN KEY ("thread_id","run_id") REFERENCES "public"."runs"("thread_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "routine_notifications_user_created_idx" ON "routine_notifications" USING btree ("user_id","created_at","id");--> statement-breakpoint
ALTER TABLE "messaging_deliveries" ADD CONSTRAINT "messaging_deliveries_outcome_unique" UNIQUE("user_id","thread_id","run_id","outcome","inbound_id");