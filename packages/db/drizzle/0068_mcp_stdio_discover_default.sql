-- Custom SQL migration file, put your code below! --
-- stdio MCP discovery: listing a stdio server's tools starts a program in
-- the bot's computer, so it asks. Same rule as DEFAULT_POLICY_RULES gives a new user; a label the user
-- already has is not added again.
INSERT INTO policy_rules (user_id, bot_id, effect, match, label)
SELECT u.id, NULL, 'ask', '{"tools":["mcp_stdio_discover"]}'::jsonb, 'default: ask before starting stdio MCP servers'
FROM users u
WHERE NOT EXISTS (
  SELECT 1 FROM policy_rules r
  WHERE r.user_id = u.id AND r.bot_id IS NULL AND r.label = 'default: ask before starting stdio MCP servers'
);
