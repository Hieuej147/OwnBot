-- Custom SQL migration file, put your code below! --
-- Boundaries and Approvals (GOV1): every tool runs unless a Boundaries rule, an approval rule or the
-- person's own settings say otherwise. The "ask" rules every user was seeded with (0015, 0028, 0029,
-- 0045, 0064, 0068) are removed, exactly as seeded: same label, every bot, same effect and match. A
-- rule the person changed or wrote is kept. Commands on the bot's computer still ask by default
-- (approval_preferences.sandbox_commands). The seeded allow rules stay: they keep the "rules" default
-- workable and change nothing under "always_allow".
DELETE FROM policy_rules r
USING (VALUES
  ('{"tools":["rename_thread"]}', 'default: ask before renaming'),
  ('{"tools":["fetch_url"]}', 'default: ask before fetching'),
  ('{"tools":["web_search"]}', 'default: ask before searching'),
  ('{"tools":["schedule_create"]}', 'default: ask before scheduling'),
  ('{"tools":["schedule_cancel"]}', 'default: ask before cancelling schedules'),
  ('{"tools":["run_command"]}', 'default: ask before running commands'),
  ('{"tools":["write_file"]}', 'default: ask before writing files'),
  ('{"tools":["mcp_stdio_discover"]}', 'default: ask before starting stdio MCP servers')
) AS d(match, label)
WHERE r.bot_id IS NULL
  AND r.effect = 'ask'
  AND r.label = d.label
  AND r.match = d.match::jsonb;
