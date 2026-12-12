ALTER TABLE "bot_deliveries" DROP CONSTRAINT "bot_delivery_recipient_run_unique";--> statement-breakpoint
ALTER TABLE "bot_deliveries" DROP CONSTRAINT "bot_delivery_effect_unique";--> statement-breakpoint
ALTER TABLE "bot_deliveries" ADD CONSTRAINT "bot_delivery_effect_unique" UNIQUE("user_id","origin_effect_id","recipient_bot_id");