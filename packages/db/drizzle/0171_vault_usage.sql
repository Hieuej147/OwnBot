ALTER TABLE "mcp_member_credentials" ADD COLUMN "created_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mcp_member_credentials" ADD COLUMN "last_used_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "secrets" ADD COLUMN "last_used_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "website_logins" ADD COLUMN "last_used_at" timestamp with time zone;