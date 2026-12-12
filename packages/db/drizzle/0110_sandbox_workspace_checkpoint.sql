ALTER TABLE "bot_computers" ADD COLUMN "workspace_pending" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "bot_computers" ADD COLUMN "workspace_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "bot_computers" ADD COLUMN "workspace_checkpoint_at" timestamp with time zone;