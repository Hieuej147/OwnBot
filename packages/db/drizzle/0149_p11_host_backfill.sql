-- Convert legacy account roles and preserve each person's existing resource access.
UPDATE user_roles SET role = 'member'
WHERE role = 'user' AND NOT EXISTS (
  SELECT 1 FROM user_roles AS existing
  WHERE existing.user_id = user_roles.user_id AND existing.role IN ('admin', 'member')
);
--> statement-breakpoint
DELETE FROM user_roles WHERE role = 'user';
--> statement-breakpoint
INSERT INTO host_bot_grants (user_id, bot_id)
SELECT user_id, id FROM bots WHERE provider IS NULL ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO host_mcp_grants (user_id, server_id)
SELECT user_id, id FROM mcp_servers ON CONFLICT DO NOTHING;
