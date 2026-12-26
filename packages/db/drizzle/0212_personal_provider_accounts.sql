CREATE TABLE "provider_accounts" (
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"home_ref" uuid NOT NULL,
	"home_generation" integer NOT NULL,
	"revision" integer NOT NULL,
	"state" text NOT NULL,
	"writer" uuid,
	"writer_expires_at" timestamp with time zone,
	CONSTRAINT "provider_accounts_user_id_provider_pk" PRIMARY KEY("user_id","provider"),
	CONSTRAINT "provider_accounts_home_ref_unique" UNIQUE("home_ref"),
	CONSTRAINT "provider_accounts_generation" CHECK ("provider_accounts"."home_generation" > 0 and "provider_accounts"."revision" > 0),
	CONSTRAINT "provider_accounts_state" CHECK ("provider_accounts"."state" in ('signed_out', 'connecting', 'ready')),
	CONSTRAINT "provider_accounts_writer" CHECK (("provider_accounts"."writer" is null) = ("provider_accounts"."writer_expires_at" is null))
);
--> statement-breakpoint
CREATE TABLE "provider_login_flows" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"credential_id" text NOT NULL,
	"home_generation" integer NOT NULL,
	"account_revision" integer NOT NULL,
	"answered_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "provider_login_flows_account" UNIQUE("user_id","provider")
);
--> statement-breakpoint
ALTER TABLE "provider_accounts" ADD CONSTRAINT "provider_accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_login_flows" ADD CONSTRAINT "provider_login_flows_user_id_provider_provider_accounts_user_id_provider_fk" FOREIGN KEY ("user_id","provider") REFERENCES "public"."provider_accounts"("user_id","provider") ON DELETE cascade ON UPDATE no action;