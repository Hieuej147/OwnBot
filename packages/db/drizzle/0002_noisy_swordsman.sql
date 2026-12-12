CREATE TABLE "bots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"instructions" text DEFAULT '' NOT NULL,
	"color" text DEFAULT '#6b7280' NOT NULL,
	"model_id" text,
	"is_default" boolean DEFAULT false NOT NULL,
	"pinned" boolean DEFAULT false NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "bots" ADD CONSTRAINT "bots_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bots_user_id_idx" ON "bots" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "bots_user_id_default_unique" ON "bots" USING btree ("user_id") WHERE "bots"."is_default";--> statement-breakpoint
-- Data migration (hand-written; the statements around it are drizzle-kit output).
-- Every existing user gets the default "Assistant" bot. Keep name and instructions in sync with
-- DEFAULT_BOT_NAME / DEFAULT_BOT_INSTRUCTIONS in src/repos/bots.ts.
INSERT INTO "bots" ("user_id", "name", "instructions", "is_default")
SELECT "id", 'Assistant', 'You are a helpful assistant in a chat application. Reply concisely in the user''s language.', true
FROM "users";--> statement-breakpoint
-- Point every existing thread at its owner's default bot, whatever text bot_id it had.
UPDATE "threads" SET "bot_id" = "bots"."id"::text
FROM "bots"
WHERE "bots"."user_id" = "threads"."user_id" AND "bots"."is_default";--> statement-breakpoint
ALTER TABLE "threads" ALTER COLUMN "bot_id" SET DATA TYPE uuid USING "bot_id"::uuid;--> statement-breakpoint
ALTER TABLE "threads" ADD CONSTRAINT "threads_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE no action ON UPDATE no action;
