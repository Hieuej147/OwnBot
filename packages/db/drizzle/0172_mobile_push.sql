CREATE TABLE "mobile_push_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"event_id" uuid NOT NULL,
	"token_id" uuid NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"batch_id" uuid,
	"ticket_id" text,
	CONSTRAINT "mobile_push_delivery_event_token_unique" UNIQUE("event_id","token_id")
);
--> statement-breakpoint
CREATE TABLE "mobile_push_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"subject_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mobile_push_event_subject_unique" UNIQUE("thread_id","kind","subject_id")
);
--> statement-breakpoint
CREATE TABLE "mobile_push_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"device_id" uuid NOT NULL,
	"token" text NOT NULL,
	CONSTRAINT "mobile_push_tokens_device_id_unique" UNIQUE("device_id"),
	CONSTRAINT "mobile_push_tokens_token_unique" UNIQUE("token")
);
--> statement-breakpoint
ALTER TABLE "host_device_keys" ADD COLUMN "last_used_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mobile_push_deliveries" ADD CONSTRAINT "mobile_push_deliveries_event_id_mobile_push_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."mobile_push_events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_push_deliveries" ADD CONSTRAINT "mobile_push_deliveries_token_id_mobile_push_tokens_id_fk" FOREIGN KEY ("token_id") REFERENCES "public"."mobile_push_tokens"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_push_events" ADD CONSTRAINT "mobile_push_events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_push_events" ADD CONSTRAINT "mobile_push_events_thread_id_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_push_tokens" ADD CONSTRAINT "mobile_push_tokens_device_id_host_device_keys_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."host_device_keys"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mobile_push_delivery_token_idx" ON "mobile_push_deliveries" USING btree ("token_id");--> statement-breakpoint
CREATE INDEX "mobile_push_delivery_batch_idx" ON "mobile_push_deliveries" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "mobile_push_event_user_created_idx" ON "mobile_push_events" USING btree ("user_id","created_at");