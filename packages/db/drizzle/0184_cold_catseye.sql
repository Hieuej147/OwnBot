ALTER TABLE "channels" ADD COLUMN "read_seq" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "mobile_push_tokens" ADD COLUMN "android_headless" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_read_seq_check" CHECK ("channels"."read_seq" between 0 and "channels"."next_message_seq");