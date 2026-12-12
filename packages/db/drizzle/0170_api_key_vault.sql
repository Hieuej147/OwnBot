CREATE TABLE "api_key_bots" (
	"key_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	CONSTRAINT "api_key_bots_key_id_bot_id_pk" PRIMARY KEY("key_id","bot_id")
);
--> statement-breakpoint
CREATE TABLE "api_keys" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"name" text NOT NULL,
	"label" text NOT NULL,
	"origin" text NOT NULL,
	"auth" jsonb NOT NULL,
	"ciphertext" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "api_keys_id_user_unique" UNIQUE("id","user_id"),
	CONSTRAINT "api_keys_user_name_unique" UNIQUE("user_id","name"),
	CONSTRAINT "api_keys_positive_revision" CHECK ("api_keys"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "run_interrupts" ADD COLUMN "secret_prompt" jsonb;--> statement-breakpoint
ALTER TABLE "api_key_bots" ADD CONSTRAINT "api_key_bots_key_user_fk" FOREIGN KEY ("key_id","user_id") REFERENCES "public"."api_keys"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_key_bots" ADD CONSTRAINT "api_key_bots_bot_user_fk" FOREIGN KEY ("bot_id","user_id") REFERENCES "public"."bots"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_bot_user_fk" FOREIGN KEY ("bot_id","user_id") REFERENCES "public"."bots"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "api_key_bots_bot_user_idx" ON "api_key_bots" USING btree ("bot_id","user_id");--> statement-breakpoint
CREATE INDEX "api_keys_bot_user_idx" ON "api_keys" USING btree ("bot_id","user_id");