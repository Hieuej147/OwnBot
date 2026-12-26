ALTER TABLE "runs" ADD COLUMN "direct_dispatch" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "execution_started_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "runs_direct_queued_idx" ON "runs" USING btree ("created_at","thread_id","id") WHERE "runs"."direct_dispatch" and "runs"."status" = 'queued';--> statement-breakpoint
CREATE INDEX "runs_direct_running_idx" ON "runs" USING btree ("lease_until") WHERE "runs"."direct_dispatch" and "runs"."status" = 'running';