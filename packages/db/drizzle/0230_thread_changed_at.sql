DROP INDEX "threads_user_id_sync_idx";--> statement-breakpoint
ALTER TABLE "threads" ADD COLUMN "changed_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
CREATE INDEX "threads_user_id_sync_idx" ON "threads" USING btree ("user_id","changed_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);