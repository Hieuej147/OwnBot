ALTER TABLE "threads" ADD COLUMN "read_seq" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "threads" ADD COLUMN "reply_seq" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "threads" ADD COLUMN "manual_unread_seq" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "threads_user_bot_unread_idx" ON "threads" USING btree ("user_id","bot_id") WHERE "threads"."archived_at" is null
      and greatest("threads"."reply_seq", "threads"."manual_unread_seq") > greatest("threads"."read_seq", "threads"."reset_seq");