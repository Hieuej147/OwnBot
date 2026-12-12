CREATE TABLE "channel_bot_threads" (
	"channel_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_bot_threads_pk" PRIMARY KEY("channel_id","bot_id"),
	CONSTRAINT "channel_bot_threads_thread_unique" UNIQUE("thread_id")
);
--> statement-breakpoint
CREATE TABLE "channel_tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"recipient_bot_id" uuid NOT NULL,
	"operation_id" text NOT NULL,
	"request_message_id" uuid NOT NULL,
	"request_seq" bigint NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"discard_reason" text,
	"execution_thread_id" uuid,
	"run_id" uuid,
	"result_message_id" uuid,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "channel_tasks_operation_unique" UNIQUE("user_id","channel_id","operation_id"),
	CONSTRAINT "channel_tasks_request_unique" UNIQUE("request_message_id"),
	CONSTRAINT "channel_tasks_result_unique" UNIQUE("result_message_id"),
	CONSTRAINT "channel_tasks_run_unique" UNIQUE("execution_thread_id","run_id"),
	CONSTRAINT "channel_tasks_status_check" CHECK ("channel_tasks"."status" in ('queued', 'admitted', 'completed', 'failed', 'cancelled', 'discarded')),
	CONSTRAINT "channel_tasks_discard_reason_check" CHECK ("channel_tasks"."discard_reason" is null or "channel_tasks"."discard_reason" in ('recipient_unavailable', 'result_unwritable')),
	CONSTRAINT "channel_tasks_operation_id_check" CHECK ("channel_tasks"."operation_id" ~ '^[A-Za-z0-9._:-]+$' and char_length("channel_tasks"."operation_id") <= 128),
	CONSTRAINT "channel_tasks_request_seq_check" CHECK ("channel_tasks"."request_seq" >= 1),
	CONSTRAINT "channel_tasks_state_check" CHECK (
    ("channel_tasks"."status" = 'queued' and "channel_tasks"."run_id" is null and "channel_tasks"."discard_reason" is null and "channel_tasks"."result_message_id" is null) or
    ("channel_tasks"."status" = 'discarded' and "channel_tasks"."discard_reason" = 'recipient_unavailable' and "channel_tasks"."run_id" is null and "channel_tasks"."result_message_id" is null) or
    ("channel_tasks"."status" = 'admitted' and "channel_tasks"."execution_thread_id" is not null and "channel_tasks"."run_id" is not null and "channel_tasks"."discard_reason" is null and "channel_tasks"."result_message_id" is null) or
    ("channel_tasks"."status" in ('completed', 'failed', 'cancelled') and "channel_tasks"."execution_thread_id" is not null and "channel_tasks"."run_id" is not null and
      (("channel_tasks"."result_message_id" is not null and "channel_tasks"."discard_reason" is null) or ("channel_tasks"."result_message_id" is null and "channel_tasks"."discard_reason" = 'result_unwritable'))))
);
--> statement-breakpoint
ALTER TABLE "channel_bot_threads" ADD CONSTRAINT "channel_bot_threads_channel_scope_fk" FOREIGN KEY ("channel_id","user_id") REFERENCES "public"."channels"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_bot_threads" ADD CONSTRAINT "channel_bot_threads_bot_scope_fk" FOREIGN KEY ("bot_id","user_id") REFERENCES "public"."bots"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_bot_threads" ADD CONSTRAINT "channel_bot_threads_thread_scope_fk" FOREIGN KEY ("thread_id","user_id","bot_id") REFERENCES "public"."threads"("id","user_id","bot_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD CONSTRAINT "channel_tasks_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD CONSTRAINT "channel_tasks_channel_scope_fk" FOREIGN KEY ("channel_id","user_id") REFERENCES "public"."channels"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD CONSTRAINT "channel_tasks_bot_scope_fk" FOREIGN KEY ("recipient_bot_id","user_id") REFERENCES "public"."bots"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD CONSTRAINT "channel_tasks_request_scope_fk" FOREIGN KEY ("request_message_id","channel_id","user_id") REFERENCES "public"."channel_messages"("id","channel_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD CONSTRAINT "channel_tasks_result_scope_fk" FOREIGN KEY ("result_message_id","channel_id","user_id") REFERENCES "public"."channel_messages"("id","channel_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD CONSTRAINT "channel_tasks_thread_scope_fk" FOREIGN KEY ("execution_thread_id","user_id","recipient_bot_id") REFERENCES "public"."threads"("id","user_id","bot_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD CONSTRAINT "channel_tasks_run_fk" FOREIGN KEY ("execution_thread_id","run_id") REFERENCES "public"."runs"("thread_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "channel_tasks_dispatch_order_idx" ON "channel_tasks" USING btree ("channel_id","recipient_bot_id","created_at","id") WHERE "channel_tasks"."status" = 'queued';--> statement-breakpoint
CREATE INDEX "channel_tasks_thread_idx" ON "channel_tasks" USING btree ("execution_thread_id","request_seq");