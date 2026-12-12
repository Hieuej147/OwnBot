ALTER TABLE "bots" ADD COLUMN "runtime_kind" text DEFAULT 'local' NOT NULL;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "runtime_endpoint_url" text;--> statement-breakpoint
ALTER TABLE "bots" ADD CONSTRAINT "bots_runtime_kind_check" CHECK ("bots"."runtime_kind" in ('local', 'agui_remote'));--> statement-breakpoint
ALTER TABLE "bots" ADD CONSTRAINT "bots_runtime_endpoint_check" CHECK (("bots"."runtime_kind" = 'local') = ("bots"."runtime_endpoint_url" is null));