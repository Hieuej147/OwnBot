UPDATE "mcp_servers"
SET "transport" = 'retired_stdio', "enabled" = false, "revision" = "revision" + 1, "updated_at" = now()
WHERE "transport" = 'stdio';
--> statement-breakpoint
DELETE FROM "mcp_stdio_bindings" AS binding
USING "mcp_servers" AS server
WHERE binding."server_id" = server."id" AND binding."user_id" = server."user_id" AND server."transport" = 'retired_stdio';
--> statement-breakpoint
DELETE FROM "bot_mcp_servers" AS grant_row
USING "mcp_servers" AS server
WHERE grant_row."server_id" = server."id" AND grant_row."user_id" = server."user_id" AND server."transport" = 'retired_stdio';
