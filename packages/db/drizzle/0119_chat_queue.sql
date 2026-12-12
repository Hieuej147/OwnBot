CREATE TABLE "chat_queue" (
	"id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"text" text NOT NULL,
	"status" text NOT NULL,
	"position" integer NOT NULL,
	"reason" text,
	"run_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chat_queue_user_id_id_pk" PRIMARY KEY("user_id","id"),
	CONSTRAINT "chat_queue_status_check" CHECK ("chat_queue"."status" in ('queued', 'steering', 'steered', 'sent', 'cancelled')),
	CONSTRAINT "chat_queue_reason_check" CHECK ("chat_queue"."reason" is null or ("chat_queue"."status" = 'queued' and "chat_queue"."reason" in ('provider_unsupported', 'steer_failed'))),
	CONSTRAINT "chat_queue_run_check" CHECK (("chat_queue"."run_id" is not null) = ("chat_queue"."status" in ('steering', 'steered', 'sent'))),
	CONSTRAINT "chat_queue_text_check" CHECK (char_length("chat_queue"."text") between 1 and 100000)
);
--> statement-breakpoint
ALTER TABLE "chat_queue" ADD CONSTRAINT "chat_queue_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_queue" ADD CONSTRAINT "chat_queue_thread_id_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_queue" ADD CONSTRAINT "chat_queue_run_fk" FOREIGN KEY ("thread_id","run_id") REFERENCES "public"."runs"("thread_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chat_queue_pending_idx" ON "chat_queue" USING btree ("user_id","thread_id","position") WHERE "chat_queue"."status" in ('queued', 'steering');