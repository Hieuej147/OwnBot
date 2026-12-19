CREATE TABLE "bot_computer_resources" (
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"resource" text NOT NULL,
	"generation" integer NOT NULL,
	"thread_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"last_used_at" timestamp with time zone NOT NULL,
	"lease_until" timestamp with time zone,
	"operation_id" uuid,
	"confirmed_views" text[],
	CONSTRAINT "bot_computer_resources_user_id_bot_id_resource_pk" PRIMARY KEY("user_id","bot_id","resource"),
	CONSTRAINT "bot_computer_resources_lease_check" CHECK (("bot_computer_resources"."operation_id" is null) = ("bot_computer_resources"."lease_until" is null))
);
--> statement-breakpoint
ALTER TABLE "bot_computer_resources" ADD CONSTRAINT "bot_computer_resources_user_id_bot_id_bot_computers_user_id_bot_id_fk" FOREIGN KEY ("user_id","bot_id") REFERENCES "public"."bot_computers"("user_id","bot_id") ON DELETE cascade ON UPDATE no action;