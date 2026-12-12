ALTER TABLE "bots" ADD COLUMN "remote_surface_epoch" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "remote_surface_key" text;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_remote_surface_key_unique" UNIQUE("thread_id","context_seq","remote_surface_key");