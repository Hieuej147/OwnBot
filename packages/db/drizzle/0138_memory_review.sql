CREATE TABLE "memory_review_contexts" (
	"thread_id" uuid NOT NULL,
	"context_seq" bigint NOT NULL,
	"through_seq" bigint NOT NULL,
	"last_turn_seq" bigint NOT NULL,
	"last_run_id" uuid NOT NULL,
	"last_turn_at" timestamp with time zone NOT NULL,
	"turns" integer NOT NULL,
	CONSTRAINT "memory_review_contexts_thread_id_context_seq_pk" PRIMARY KEY("thread_id","context_seq")
);
--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "memory_review_interval" integer DEFAULT 20 NOT NULL;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "memory_clear_version" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "memory_review_contexts" ADD CONSTRAINT "memory_review_contexts_thread_id_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bots" ADD CONSTRAINT "bots_memory_review_interval_check" CHECK ("bots"."memory_review_interval" in (0, 10, 20, 40));