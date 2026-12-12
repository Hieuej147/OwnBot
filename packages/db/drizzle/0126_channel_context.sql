ALTER TABLE "channel_messages" DROP CONSTRAINT "channel_messages_kind_check";--> statement-breakpoint
ALTER TABLE "channel_bot_threads" ADD COLUMN "retired_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "isolated" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "reset_seq" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "summary_through" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "summary_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "summary_text" text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "channel_bot_threads_current_unique" ON "channel_bot_threads" USING btree ("channel_id","bot_id") WHERE "channel_bot_threads"."retired_at" is null;--> statement-breakpoint
ALTER TABLE "channel_bot_threads" DROP CONSTRAINT "channel_bot_threads_pk";
--> statement-breakpoint
ALTER TABLE "channel_bot_threads" ADD CONSTRAINT "channel_bot_threads_pk" PRIMARY KEY("thread_id");--> statement-breakpoint
ALTER TABLE "channel_messages" ADD CONSTRAINT "channel_messages_kind_check" CHECK ("channel_messages"."kind" in ('message', 'activity', 'context_reset'));