CREATE TABLE "bot_computers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"provider_kind" text NOT NULL,
	"provider_ref" text,
	"state" text DEFAULT 'stopped' NOT NULL,
	"generation" integer DEFAULT 0 NOT NULL,
	"fence" integer DEFAULT 0 NOT NULL,
	"lease_owner" uuid,
	"lease_until" timestamp with time zone,
	"dirty" boolean DEFAULT false NOT NULL,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bot_computers_user_bot_unique" UNIQUE("user_id","bot_id"),
	CONSTRAINT "bot_computers_state_check" CHECK ("bot_computers"."state" in ('stopped', 'booting', 'running', 'error')),
	CONSTRAINT "bot_computers_provider_kind_check" CHECK ("bot_computers"."provider_kind" in ('docker', 'fake')),
	CONSTRAINT "bot_computers_generation_check" CHECK ("bot_computers"."generation" >= 0 and "bot_computers"."fence" >= 0),
	CONSTRAINT "bot_computers_lease_check" CHECK (("bot_computers"."lease_owner" is null) = ("bot_computers"."lease_until" is null))
);
--> statement-breakpoint
ALTER TABLE "bot_computers" ADD CONSTRAINT "bot_computers_bot_id_user_id_fk" FOREIGN KEY ("bot_id","user_id") REFERENCES "public"."bots"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bot_computers_reap_idx" ON "bot_computers" USING btree ("state","last_used_at");