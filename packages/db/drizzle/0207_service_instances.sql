CREATE TABLE "service_instances" (
	"id" uuid PRIMARY KEY NOT NULL,
	"role" text NOT NULL,
	"version" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"last_seen" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "service_instances_role_check" CHECK ("service_instances"."role" in ('api', 'worker', 'supervisor'))
);
--> statement-breakpoint
CREATE INDEX "service_instances_role_last_seen_idx" ON "service_instances" USING btree ("role","last_seen");