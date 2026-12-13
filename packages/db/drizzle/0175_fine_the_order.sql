ALTER TABLE "chat_queue" DROP CONSTRAINT "chat_queue_text_check";--> statement-breakpoint
DROP INDEX "artifacts_family_name_unique";--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "pending_chat_upload" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_queue" ADD COLUMN "attachments" jsonb;--> statement-breakpoint
CREATE INDEX "artifacts_pending_chat_upload_idx" ON "artifacts" USING btree ("created_at","id") WHERE "artifacts"."pending_chat_upload";--> statement-breakpoint
CREATE UNIQUE INDEX "artifacts_family_name_unique" ON "artifacts" USING btree ("user_id",coalesce("bot_id", '00000000-0000-0000-0000-000000000000'::uuid),coalesce("channel_id", '00000000-0000-0000-0000-000000000000'::uuid),lower("name")) WHERE "artifacts"."version" = 1 and "artifacts"."operation_key" not like 'chat-upload:%';--> statement-breakpoint
ALTER TABLE "chat_queue" ADD CONSTRAINT "chat_queue_text_check" CHECK (char_length("chat_queue"."text") <= 100000
    and (char_length("chat_queue"."text") > 0 or coalesce(jsonb_array_length("chat_queue"."attachments"), 0) > 0));