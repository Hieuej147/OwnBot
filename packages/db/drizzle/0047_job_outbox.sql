CREATE TABLE "job_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"key" text NOT NULL,
	"operation" text NOT NULL,
	"job" jsonb NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"published_revision" integer,
	"available_at" timestamp with time zone NOT NULL,
	"max_attempts" integer DEFAULT 10 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_outbox_user_key_unique" UNIQUE("user_id","key"),
	CONSTRAINT "job_outbox_operation_check" CHECK ("job_outbox"."operation" in ('enqueue', 'cancel')),
	CONSTRAINT "job_outbox_revision_check" CHECK ("job_outbox"."revision" > 0 and ("job_outbox"."published_revision" is null or "job_outbox"."published_revision" between 1 and "job_outbox"."revision")),
	CONSTRAINT "job_outbox_attempts_check" CHECK ("job_outbox"."max_attempts" between 1 and 25),
	CONSTRAINT "job_outbox_scope_check" CHECK (left("job_outbox"."key", 37) = "job_outbox"."user_id"::text || ':' and "job_outbox"."job"->'payload'->>'userId' = "job_outbox"."user_id"::text)
);
--> statement-breakpoint
ALTER TABLE "job_outbox" ADD CONSTRAINT "job_outbox_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "job_outbox_scan_idx" ON "job_outbox" USING btree ("created_at","id");