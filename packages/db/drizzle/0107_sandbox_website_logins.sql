CREATE TABLE "website_logins" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"name" text NOT NULL,
	"origin" text NOT NULL,
	"fields" jsonb NOT NULL,
	"ciphertext" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "website_logins_user_bot_name_unique" UNIQUE("user_id","bot_id","name")
);
--> statement-breakpoint
ALTER TABLE "website_logins" ADD CONSTRAINT "website_logins_bot_user_fk" FOREIGN KEY ("bot_id","user_id") REFERENCES "public"."bots"("id","user_id") ON DELETE cascade ON UPDATE no action;