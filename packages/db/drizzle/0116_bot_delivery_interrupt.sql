ALTER TABLE "bot_deliveries" DROP CONSTRAINT "bot_delivery_dispatch_state";--> statement-breakpoint
ALTER TABLE "bot_deliveries" ADD COLUMN "interrupted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bot_deliveries" ADD CONSTRAINT "bot_delivery_dispatch_state" CHECK (
    ("bot_deliveries"."status" = 'queued' and "bot_deliveries"."recipient_run_id" is null and "bot_deliveries"."recipient_message_id" is null and "bot_deliveries"."discard_reason" is null) or
    ("bot_deliveries"."status" = 'admitted' and "bot_deliveries"."recipient_run_id" is not null and "bot_deliveries"."recipient_message_id" is not null and "bot_deliveries"."discard_reason" is null) or
    ("bot_deliveries"."status" = 'discarded' and "bot_deliveries"."recipient_run_id" is null and "bot_deliveries"."recipient_message_id" is null and "bot_deliveries"."discard_reason" in ('recipient_unavailable', 'cancelled')));