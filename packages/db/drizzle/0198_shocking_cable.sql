ALTER TABLE "artifacts" DROP CONSTRAINT "artifacts_size_check";--> statement-breakpoint
ALTER TABLE "artifacts" ALTER COLUMN "size_bytes" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "channel_messages" ADD COLUMN "source_message_ids" jsonb;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_size_check" CHECK ("artifacts"."size_bytes" >= 0);