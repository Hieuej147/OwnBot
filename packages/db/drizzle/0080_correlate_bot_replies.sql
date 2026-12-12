ALTER TABLE "bot_deliveries" ALTER COLUMN "origin_effect_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "bot_deliveries" ALTER COLUMN "args_fingerprint" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "bot_deliveries" ADD COLUMN "reply_to_message_id" uuid;--> statement-breakpoint
ALTER TABLE "bot_deliveries" ADD CONSTRAINT "bot_delivery_owner_unique" UNIQUE("user_id","id");--> statement-breakpoint
ALTER TABLE "bot_deliveries" ADD CONSTRAINT "bot_delivery_reply_unique" UNIQUE("user_id","reply_to_message_id");--> statement-breakpoint
ALTER TABLE "bot_deliveries" ADD CONSTRAINT "bot_delivery_reply_fyi" CHECK ("bot_deliveries"."reply_to_message_id" is null or not "bot_deliveries"."expects_reply");--> statement-breakpoint
ALTER TABLE "bot_deliveries" ADD CONSTRAINT "bot_delivery_origin" CHECK (
    ("bot_deliveries"."origin_effect_id" is not null and "bot_deliveries"."args_fingerprint" is not null) or
    ("bot_deliveries"."origin_effect_id" is null and "bot_deliveries"."args_fingerprint" is null and "bot_deliveries"."reply_to_message_id" is not null)
  );