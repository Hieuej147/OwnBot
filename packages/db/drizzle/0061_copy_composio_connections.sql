-- Custom SQL migration file, put your code below! --
-- Composio connections move to the generic connection tables (connector_id 'composio', app = toolkit).
-- Ids and revisions are kept: approvals and audit rows name a connection by id and revision.
INSERT INTO "connections" ("id", "user_id", "connector_id", "app", "external_account_id", "status", "revision", "created_at", "updated_at")
SELECT "id", "user_id", 'composio', "toolkit", "connected_account_id", "status", "revision", "created_at", "updated_at"
FROM "composio_connections";
--> statement-breakpoint
INSERT INTO "bot_connection_grants" ("user_id", "bot_id", "connection_id", "allow_all_tools", "allowed_tools", "created_at", "updated_at")
SELECT "user_id", "bot_id", "connection_id", "allow_all_tools", "allowed_tools", "created_at", "updated_at"
FROM "bot_composio_toolkits";
--> statement-breakpoint
INSERT INTO "connection_connect_states" ("id", "user_id", "connector_id", "app", "state_hash", "redirect_url", "expires_at", "used_at", "created_at")
SELECT "id", "user_id", 'composio', "toolkit", "state_hash", "redirect_url", "expires_at", "used_at", "created_at"
FROM "composio_connect_states";
