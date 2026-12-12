ALTER TABLE "runs" ADD COLUMN "lease_owner" uuid;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "lease_fence" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "stop_requested_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "runs_expired_lease_idx" ON "runs" USING btree ("lease_until") WHERE "runs"."status" = 'running' and "runs"."lease_owner" is not null;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_lease_check" CHECK ("runs"."lease_fence" >= 0 and (("runs"."lease_owner" is null) = ("runs"."lease_until" is null)));