CREATE TABLE "schedule_coalesces" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"schedule_id" uuid NOT NULL,
	"cursor" timestamp with time zone NOT NULL,
	"until" timestamp with time zone NOT NULL,
	"cron" text NOT NULL,
	"timezone" text NOT NULL,
	"triggers" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "schedule_coalesces" ADD CONSTRAINT "schedule_coalesces_schedule_user_fk" FOREIGN KEY ("schedule_id","user_id") REFERENCES "public"."schedules"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "schedule_coalesces_user_created_idx" ON "schedule_coalesces" USING btree ("user_id","created_at");