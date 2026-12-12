ALTER TABLE "bots" DROP CONSTRAINT "bots_provider_runtime_check";--> statement-breakpoint
ALTER TABLE "bots" ALTER COLUMN "runtime_kind" SET DEFAULT 'cli';--> statement-breakpoint
ALTER TABLE "bots" ADD CONSTRAINT "bots_provider_runtime_check" CHECK (("bots"."runtime_kind" = 'cli') or "bots"."provider" is null);