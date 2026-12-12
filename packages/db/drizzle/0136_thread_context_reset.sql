ALTER TABLE "messages" ADD COLUMN "context_seq" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "threads" ADD COLUMN "reset_seq" bigint DEFAULT 0 NOT NULL;