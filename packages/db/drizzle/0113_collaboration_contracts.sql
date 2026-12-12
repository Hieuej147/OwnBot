ALTER TABLE "bot_deliveries" DROP CONSTRAINT "bot_delivery_text_length";--> statement-breakpoint
ALTER TABLE "channel_sends" ADD COLUMN "root_initiator" text DEFAULT 'person' NOT NULL;--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD COLUMN "root_initiator" text DEFAULT 'person' NOT NULL;--> statement-breakpoint
ALTER TABLE "bot_deliveries" ADD CONSTRAINT "bot_delivery_text_length" CHECK (char_length("bot_deliveries"."text") between 1 and 100000);--> statement-breakpoint
ALTER TABLE "channel_sends" ADD CONSTRAINT "channel_sends_root_initiator_check" CHECK ("channel_sends"."root_initiator" in ('person', 'routine', 'bot'));--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD CONSTRAINT "channel_tasks_root_initiator_check" CHECK ("channel_tasks"."root_initiator" in ('person', 'routine', 'bot'));