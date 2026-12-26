CREATE TABLE "shared_provider_quotas" (
	"owner_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"daily_run_limit" integer,
	"concurrent_run_limit" integer,
	CONSTRAINT "shared_provider_quotas_owner_id_user_id_provider_pk" PRIMARY KEY("owner_id","user_id","provider"),
	CONSTRAINT "shared_provider_quota_provider" CHECK ("shared_provider_quotas"."provider" in ('claude', 'codex', 'opencode', 'pi', 'inception', 'deepseek', 'openrouter')),
	CONSTRAINT "shared_provider_quota_limits" CHECK ("shared_provider_quotas"."daily_run_limit" between 1 and 10000 and "shared_provider_quotas"."concurrent_run_limit" between 1 and 100)
);
--> statement-breakpoint
DROP INDEX "owner_provider_runs_usage_idx";--> statement-breakpoint
ALTER TABLE "host_member_providers" ADD COLUMN "enabled_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "owner_provider_runs" ADD COLUMN "owner_id" uuid;--> statement-breakpoint
ALTER TABLE "shared_provider_quotas" ADD CONSTRAINT "shared_provider_quotas_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shared_provider_quotas" ADD CONSTRAINT "shared_provider_quotas_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_provider_runs" ADD CONSTRAINT "owner_provider_runs_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "owner_provider_runs_usage_idx" ON "owner_provider_runs" USING btree ("owner_id","user_id","provider","mode","admitted_at");