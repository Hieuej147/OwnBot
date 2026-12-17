ALTER TABLE "mobile_push_tokens" ADD COLUMN "messages" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "mobile_push_tokens" ADD COLUMN "attention" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "mobile_push_tokens" ADD COLUMN "routines" boolean DEFAULT true NOT NULL;