CREATE TABLE "channel_sends" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"operation_id" text NOT NULL,
	"fingerprint" text NOT NULL,
	"message_id" uuid NOT NULL,
	"routing" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "channel_sends_operation_unique" UNIQUE("user_id","channel_id","operation_id"),
	CONSTRAINT "channel_sends_message_unique" UNIQUE("message_id"),
	CONSTRAINT "channel_sends_routing_check" CHECK ("channel_sends"."routing" in ('addressed', 'reply', 'follow_up', 'only_member', 'lead_pending', 'lead', 'note'))
);
--> statement-breakpoint
ALTER TABLE "channel_tasks" DROP CONSTRAINT "channel_tasks_operation_unique";--> statement-breakpoint
ALTER TABLE "channel_tasks" DROP CONSTRAINT "channel_tasks_request_unique";--> statement-breakpoint
ALTER TABLE "channel_tasks" DROP CONSTRAINT "channel_tasks_discard_reason_check";--> statement-breakpoint
ALTER TABLE "channel_tasks" DROP CONSTRAINT "channel_tasks_state_check";--> statement-breakpoint
ALTER TABLE "channel_messages" ADD COLUMN "kind" text DEFAULT 'message' NOT NULL;--> statement-breakpoint
ALTER TABLE "channel_messages" ADD COLUMN "reply_to_message_id" uuid;--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD COLUMN "kind" text DEFAULT 'request' NOT NULL;--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD COLUMN "parent_task_id" uuid;--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD COLUMN "requested_by_bot_id" uuid;--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "instructions" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "lead_bot_id" uuid;--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "channel_sends" ADD CONSTRAINT "channel_sends_channel_scope_fk" FOREIGN KEY ("channel_id","user_id") REFERENCES "public"."channels"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_sends" ADD CONSTRAINT "channel_sends_message_scope_fk" FOREIGN KEY ("message_id","channel_id","user_id") REFERENCES "public"."channel_messages"("id","channel_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_messages" ADD CONSTRAINT "channel_messages_reply_scope_fk" FOREIGN KEY ("reply_to_message_id","channel_id","user_id") REFERENCES "public"."channel_messages"("id","channel_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD CONSTRAINT "channel_tasks_requester_scope_fk" FOREIGN KEY ("requested_by_bot_id","user_id") REFERENCES "public"."bots"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_lead_bot_scope_fk" FOREIGN KEY ("lead_bot_id","user_id") REFERENCES "public"."bots"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "channel_tasks_request_idx" ON "channel_tasks" USING btree ("request_message_id");--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD CONSTRAINT "channel_tasks_operation_recipient_unique" UNIQUE("user_id","channel_id","operation_id","recipient_bot_id");--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD CONSTRAINT "channel_tasks_scope_unique" UNIQUE("id","channel_id","user_id");--> statement-breakpoint
ALTER TABLE "channel_messages" ADD CONSTRAINT "channel_messages_kind_check" CHECK ("channel_messages"."kind" in ('message', 'activity'));--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD CONSTRAINT "channel_tasks_kind_check" CHECK ("channel_tasks"."kind" in ('request', 'subtask', 'continuation'));--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD CONSTRAINT "channel_tasks_parent_check" CHECK (("channel_tasks"."kind" = 'request') = ("channel_tasks"."parent_task_id" is null));--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD CONSTRAINT "channel_tasks_discard_reason_check" CHECK ("channel_tasks"."discard_reason" is null or "channel_tasks"."discard_reason" in ('recipient_unavailable', 'result_unwritable', 'stopped', 'channel_archived'));--> statement-breakpoint
ALTER TABLE "channel_tasks" ADD CONSTRAINT "channel_tasks_state_check" CHECK (
    ("channel_tasks"."status" = 'queued' and "channel_tasks"."run_id" is null and "channel_tasks"."discard_reason" is null and "channel_tasks"."result_message_id" is null) or
    ("channel_tasks"."status" = 'discarded' and "channel_tasks"."discard_reason" in ('recipient_unavailable', 'stopped', 'channel_archived') and "channel_tasks"."run_id" is null and "channel_tasks"."result_message_id" is null) or
    ("channel_tasks"."status" = 'admitted' and "channel_tasks"."execution_thread_id" is not null and "channel_tasks"."run_id" is not null and "channel_tasks"."discard_reason" is null and "channel_tasks"."result_message_id" is null) or
    ("channel_tasks"."status" in ('completed', 'failed', 'cancelled') and "channel_tasks"."execution_thread_id" is not null and "channel_tasks"."run_id" is not null and
      (("channel_tasks"."result_message_id" is not null and "channel_tasks"."discard_reason" is null) or ("channel_tasks"."result_message_id" is null and "channel_tasks"."discard_reason" = 'result_unwritable'))));--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_instructions_length" CHECK (char_length("channels"."instructions") <= 4000);