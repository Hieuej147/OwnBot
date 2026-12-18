CREATE TABLE "bot_computer_sessions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"generation" integer NOT NULL,
	"fence" integer NOT NULL,
	"lane" text NOT NULL,
	"run_id" uuid,
	"lease_until" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "bot_computers" ADD COLUMN "session_capacity" integer;--> statement-breakpoint
ALTER TABLE "bot_computer_sessions" ADD CONSTRAINT "bot_computer_sessions_user_id_bot_id_bot_computers_user_id_bot_id_fk" FOREIGN KEY ("user_id","bot_id") REFERENCES "public"."bot_computers"("user_id","bot_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bot_computer_sessions_scope_idx" ON "bot_computer_sessions" USING btree ("user_id","bot_id","lease_until");