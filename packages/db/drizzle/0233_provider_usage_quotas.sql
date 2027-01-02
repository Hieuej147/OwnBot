ALTER TABLE "owner_provider_grants" ADD COLUMN "daily_token_limit" integer;--> statement-breakpoint
ALTER TABLE "owner_provider_grants" ADD COLUMN "daily_cost_limit_usd" numeric;--> statement-breakpoint
ALTER TABLE "shared_provider_quotas" ADD COLUMN "daily_token_limit" integer;--> statement-breakpoint
ALTER TABLE "shared_provider_quotas" ADD COLUMN "daily_cost_limit_usd" numeric;--> statement-breakpoint
ALTER TABLE "owner_provider_grants" ADD CONSTRAINT "owner_provider_grant_usage_quota" CHECK ("owner_provider_grants"."daily_token_limit" between 1 and 2147483647
    and "owner_provider_grants"."daily_cost_limit_usd" between 0.01 and 10000);--> statement-breakpoint
ALTER TABLE "shared_provider_quotas" ADD CONSTRAINT "shared_provider_usage_quota_limits" CHECK ("shared_provider_quotas"."daily_token_limit" between 1 and 2147483647
    and "shared_provider_quotas"."daily_cost_limit_usd" between 0.01 and 10000);