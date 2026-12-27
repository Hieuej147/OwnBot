CREATE TABLE "gateway_account_blob_cleanup" (
	"blob_id" uuid PRIMARY KEY NOT NULL,
	"deployment" text NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"live_blob_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gateway_account_blob_cleanup_live" CHECK ("gateway_account_blob_cleanup"."live_blob_id" is null or "gateway_account_blob_cleanup"."live_blob_id" = "gateway_account_blob_cleanup"."blob_id")
);
--> statement-breakpoint
CREATE TABLE "gateway_provider_accounts" (
	"deployment" text NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"status" text NOT NULL,
	"blob_id" uuid,
	"generation" integer DEFAULT 0 NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"attempt_id" uuid,
	"attempt_kind" text,
	"attempt_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gateway_provider_accounts_user_id_provider_deployment_pk" PRIMARY KEY("user_id","provider","deployment"),
	CONSTRAINT "gateway_provider_accounts_blob_id_unique" UNIQUE("blob_id"),
	CONSTRAINT "gateway_provider_accounts_attempt_id_unique" UNIQUE("attempt_id"),
	CONSTRAINT "gateway_provider_accounts_status" CHECK ("gateway_provider_accounts"."status" in ('connecting', 'ready', 'needs_reconnect') and ("gateway_provider_accounts"."status" <> 'ready' or "gateway_provider_accounts"."blob_id" is not null)),
	CONSTRAINT "gateway_provider_accounts_attempt" CHECK (("gateway_provider_accounts"."attempt_id" is null and "gateway_provider_accounts"."attempt_kind" is null and "gateway_provider_accounts"."attempt_expires_at" is null)
    or ("gateway_provider_accounts"."attempt_id" is not null and "gateway_provider_accounts"."attempt_kind" is not null and "gateway_provider_accounts"."attempt_kind" in ('replace', 'refresh') and "gateway_provider_accounts"."attempt_expires_at" is not null)),
	CONSTRAINT "gateway_provider_accounts_generation" CHECK ("gateway_provider_accounts"."generation" >= "gateway_provider_accounts"."revision" and "gateway_provider_accounts"."revision" >= 0)
);
--> statement-breakpoint
ALTER TABLE "gateway_account_blob_cleanup" ADD CONSTRAINT "gateway_account_blob_cleanup_live_blob_id_gateway_provider_accounts_blob_id_fk" FOREIGN KEY ("live_blob_id") REFERENCES "public"."gateway_provider_accounts"("blob_id") ON DELETE set null ON UPDATE set null;--> statement-breakpoint
ALTER TABLE "gateway_provider_accounts" ADD CONSTRAINT "gateway_provider_accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gateway_account_blob_cleanup_live_idx" ON "gateway_account_blob_cleanup" USING btree ("live_blob_id");--> statement-breakpoint
CREATE INDEX "gateway_account_blob_cleanup_pending_idx" ON "gateway_account_blob_cleanup" USING btree ("deployment","blob_id") WHERE "gateway_account_blob_cleanup"."live_blob_id" is null;