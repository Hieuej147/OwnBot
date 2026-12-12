CREATE TABLE "bot_connection_grants" (
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"allow_all_tools" boolean DEFAULT false NOT NULL,
	"allowed_tools" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bot_connection_grants_bot_id_connection_id_pk" PRIMARY KEY("bot_id","connection_id")
);
--> statement-breakpoint
CREATE TABLE "connection_connect_states" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"connector_id" text NOT NULL,
	"app" text NOT NULL,
	"state_hash" text,
	"redirect_url" text,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connection_connect_states_state_hash_unique" UNIQUE("state_hash"),
	CONSTRAINT "connection_connect_states_connector_check" CHECK ("connection_connect_states"."connector_id" in ('composio'))
);
--> statement-breakpoint
CREATE TABLE "connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"connector_id" text NOT NULL,
	"app" text NOT NULL,
	"external_account_id" text,
	"status" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connections_user_connector_app_unique" UNIQUE("user_id","connector_id","app"),
	CONSTRAINT "connections_id_user_id_unique" UNIQUE("id","user_id"),
	CONSTRAINT "connections_connector_check" CHECK ("connections"."connector_id" in ('composio')),
	CONSTRAINT "connections_status_check" CHECK ("connections"."status" in ('active', 'revoked')),
	CONSTRAINT "connections_active_account_check" CHECK ("connections"."status" <> 'active' or "connections"."external_account_id" is not null),
	CONSTRAINT "connections_revision_check" CHECK ("connections"."revision" >= 1)
);
--> statement-breakpoint
ALTER TABLE "bot_connection_grants" ADD CONSTRAINT "bot_connection_grants_bot_id_user_id_fk" FOREIGN KEY ("bot_id","user_id") REFERENCES "public"."bots"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_connection_grants" ADD CONSTRAINT "bot_connection_grants_connection_id_user_id_fk" FOREIGN KEY ("connection_id","user_id") REFERENCES "public"."connections"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connection_connect_states" ADD CONSTRAINT "connection_connect_states_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connections" ADD CONSTRAINT "connections_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bot_connection_grants_connection_id_idx" ON "bot_connection_grants" USING btree ("connection_id");--> statement-breakpoint
CREATE INDEX "connection_connect_states_user_id_idx" ON "connection_connect_states" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "connection_connect_states_open_pending_unique" ON "connection_connect_states" USING btree ("user_id","connector_id","app") WHERE "connection_connect_states"."state_hash" is null and "connection_connect_states"."used_at" is null;