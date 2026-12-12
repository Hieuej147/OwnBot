ALTER TABLE "bot_deliveries" ADD COLUMN "status" text DEFAULT 'queued' NOT NULL;--> statement-breakpoint
ALTER TABLE "bot_deliveries" ADD COLUMN "discard_reason" text;--> statement-breakpoint
ALTER TABLE "bot_deliveries" ADD COLUMN "recipient_run_id" uuid;--> statement-breakpoint
ALTER TABLE "bot_deliveries" ADD COLUMN "recipient_message_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "bot_message" jsonb;--> statement-breakpoint
ALTER TABLE "bot_deliveries" ADD CONSTRAINT "bot_delivery_recipient_run_fk" FOREIGN KEY ("recipient_thread_id","recipient_run_id") REFERENCES "public"."runs"("thread_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_deliveries" ADD CONSTRAINT "bot_delivery_recipient_message_fk" FOREIGN KEY ("recipient_thread_id","recipient_message_id") REFERENCES "public"."messages"("thread_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_deliveries" ADD CONSTRAINT "bot_delivery_recipient_run_unique" UNIQUE("recipient_thread_id","recipient_run_id");--> statement-breakpoint
ALTER TABLE "bot_deliveries" ADD CONSTRAINT "bot_delivery_recipient_message_unique" UNIQUE("recipient_thread_id","recipient_message_id");--> statement-breakpoint
ALTER TABLE "bot_deliveries" ADD CONSTRAINT "bot_delivery_dispatch_state" CHECK (
    ("bot_deliveries"."status" = 'queued' and "bot_deliveries"."recipient_run_id" is null and "bot_deliveries"."recipient_message_id" is null and "bot_deliveries"."discard_reason" is null) or
    ("bot_deliveries"."status" = 'admitted' and "bot_deliveries"."recipient_run_id" is not null and "bot_deliveries"."recipient_message_id" is not null and "bot_deliveries"."discard_reason" is null) or
    ("bot_deliveries"."status" = 'discarded' and "bot_deliveries"."recipient_run_id" is null and "bot_deliveries"."recipient_message_id" is null and "bot_deliveries"."discard_reason" is not null and "bot_deliveries"."discard_reason" = 'recipient_unavailable'));