CREATE TABLE "bot_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"sender_bot_id" uuid NOT NULL,
	"sender_name" text NOT NULL,
	"source_thread_id" uuid NOT NULL,
	"source_run_id" uuid NOT NULL,
	"recipient_bot_id" uuid NOT NULL,
	"recipient_thread_id" uuid NOT NULL,
	"origin_effect_id" uuid NOT NULL,
	"args_fingerprint" text NOT NULL,
	"text" text NOT NULL,
	"expects_reply" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "bot_delivery_effect_unique" UNIQUE("user_id","origin_effect_id"),
	CONSTRAINT "bot_delivery_distinct_bots" CHECK ("bot_deliveries"."sender_bot_id" <> "bot_deliveries"."recipient_bot_id"),
	CONSTRAINT "bot_delivery_fingerprint" CHECK ("bot_deliveries"."args_fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "bot_delivery_text_length" CHECK (char_length("bot_deliveries"."text") between 1 and 16000)
);
--> statement-breakpoint
CREATE TABLE "bot_inboxes" (
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	CONSTRAINT "bot_inboxes_user_id_bot_id_pk" PRIMARY KEY("user_id","bot_id"),
	CONSTRAINT "bot_inboxes_thread_id_unique" UNIQUE("thread_id")
);
--> statement-breakpoint
ALTER TABLE "bot_deliveries" ADD CONSTRAINT "bot_delivery_source_thread_scope_fk" FOREIGN KEY ("source_thread_id","user_id","sender_bot_id") REFERENCES "public"."threads"("id","user_id","bot_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_deliveries" ADD CONSTRAINT "bot_delivery_recipient_thread_scope_fk" FOREIGN KEY ("recipient_thread_id","user_id","recipient_bot_id") REFERENCES "public"."threads"("id","user_id","bot_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_deliveries" ADD CONSTRAINT "bot_delivery_run_scope_fk" FOREIGN KEY ("source_thread_id","source_run_id") REFERENCES "public"."runs"("thread_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_deliveries" ADD CONSTRAINT "bot_delivery_effect_scope_fk" FOREIGN KEY ("origin_effect_id","user_id","source_thread_id","sender_bot_id") REFERENCES "public"."external_effects"("id","user_id","thread_id","bot_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_inboxes" ADD CONSTRAINT "bot_inbox_thread_scope_fk" FOREIGN KEY ("thread_id","user_id","bot_id") REFERENCES "public"."threads"("id","user_id","bot_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bot_delivery_inbox_order" ON "bot_deliveries" USING btree ("user_id","recipient_thread_id","created_at","id");--> statement-breakpoint
CREATE INDEX "bot_delivery_source_thread_idx" ON "bot_deliveries" USING btree ("source_thread_id");--> statement-breakpoint
CREATE INDEX "bot_delivery_recipient_thread_idx" ON "bot_deliveries" USING btree ("recipient_thread_id");--> statement-breakpoint
CREATE INDEX "bot_delivery_origin_effect_idx" ON "bot_deliveries" USING btree ("origin_effect_id");