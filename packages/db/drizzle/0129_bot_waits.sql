CREATE TABLE "bot_waits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"schedule_id" uuid,
	"request_thread_id" uuid NOT NULL,
	"request_text" text NOT NULL,
	"note" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"woken_at" timestamp with time zone,
	"wake_thread_id" uuid,
	"wake_run_id" uuid,
	CONSTRAINT "bot_waits_note_length_check" CHECK (char_length("bot_waits"."note") between 1 and 2000),
	CONSTRAINT "bot_waits_request_length_check" CHECK (char_length("bot_waits"."request_text") <= 16384)
);
--> statement-breakpoint
ALTER TABLE "bot_waits" ADD CONSTRAINT "bot_waits_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_waits" ADD CONSTRAINT "bot_waits_schedule_id_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."schedules"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_waits" ADD CONSTRAINT "bot_waits_bot_user_fk" FOREIGN KEY ("bot_id","user_id") REFERENCES "public"."bots"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bot_waits_user_bot_idx" ON "bot_waits" USING btree ("user_id","bot_id","created_at");