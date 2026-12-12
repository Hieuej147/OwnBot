CREATE TABLE "bot_mcp_servers" (
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"server_id" uuid NOT NULL,
	"allow_all_tools" boolean DEFAULT false NOT NULL,
	"allowed_tools" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bot_mcp_servers_bot_id_server_id_pk" PRIMARY KEY("bot_id","server_id")
);
--> statement-breakpoint
CREATE TABLE "mcp_servers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"transport" text NOT NULL,
	"endpoint" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_servers_user_id_slug_unique" UNIQUE("user_id","slug"),
	CONSTRAINT "mcp_servers_id_user_id_unique" UNIQUE("id","user_id"),
	CONSTRAINT "mcp_servers_transport_check" CHECK ("mcp_servers"."transport" in ('streamable_http', 'sse')),
	CONSTRAINT "mcp_servers_slug_check" CHECK ("mcp_servers"."slug" ~ '^[a-z0-9]([a-z0-9_-]{0,22}[a-z0-9-])?$' and position('__' in "mcp_servers"."slug") = 0),
	CONSTRAINT "mcp_servers_revision_check" CHECK ("mcp_servers"."revision" >= 1)
);
--> statement-breakpoint
ALTER TABLE "bot_mcp_servers" ADD CONSTRAINT "bot_mcp_servers_bot_id_user_id_fk" FOREIGN KEY ("bot_id","user_id") REFERENCES "public"."bots"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_mcp_servers" ADD CONSTRAINT "bot_mcp_servers_server_id_user_id_fk" FOREIGN KEY ("server_id","user_id") REFERENCES "public"."mcp_servers"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_servers" ADD CONSTRAINT "mcp_servers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bot_mcp_servers_server_id_idx" ON "bot_mcp_servers" USING btree ("server_id");