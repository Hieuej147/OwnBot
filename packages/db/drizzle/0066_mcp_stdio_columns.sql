CREATE TABLE "mcp_stdio_bindings" (
	"user_id" uuid NOT NULL,
	"server_id" uuid NOT NULL,
	"env_name" text NOT NULL,
	"secret_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_stdio_bindings_pk" PRIMARY KEY("server_id","env_name"),
	CONSTRAINT "mcp_stdio_bindings_env_name_check" CHECK ("mcp_stdio_bindings"."env_name" ~ '^[A-Z][A-Z0-9_]{0,63}$')
);
--> statement-breakpoint
ALTER TABLE "mcp_servers" DROP CONSTRAINT "mcp_servers_transport_check";--> statement-breakpoint
ALTER TABLE "mcp_servers" ALTER COLUMN "endpoint" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "mcp_servers" ADD COLUMN "stdio_profile" text;--> statement-breakpoint
ALTER TABLE "mcp_stdio_bindings" ADD CONSTRAINT "mcp_stdio_bindings_server_id_user_id_fk" FOREIGN KEY ("server_id","user_id") REFERENCES "public"."mcp_servers"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_stdio_bindings" ADD CONSTRAINT "mcp_stdio_bindings_secret_id_user_id_fk" FOREIGN KEY ("secret_id","user_id") REFERENCES "public"."secrets"("id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mcp_stdio_bindings_secret_id_idx" ON "mcp_stdio_bindings" USING btree ("secret_id");--> statement-breakpoint
ALTER TABLE "mcp_servers" ADD CONSTRAINT "mcp_servers_transport_check" CHECK ("mcp_servers"."transport" in ('streamable_http', 'sse', 'stdio'));