-- Custom SQL migration file, put your code below! --
-- Sandbox tools: shell and writes ask, listing and reading are allowed.
-- Same rules as DEFAULT_POLICY_RULES gives a new user; a label the user already has is not added again.
INSERT INTO policy_rules (user_id, bot_id, effect, match, label)
SELECT u.id, NULL, d.effect, d.match::jsonb, d.label
FROM users u
CROSS JOIN (VALUES
  ('ask', '{"tools":["run_command"]}', 'default: ask before running commands'),
  ('ask', '{"tools":["write_file"]}', 'default: ask before writing files'),
  ('allow', '{"tools":["list_files","read_file"]}', 'default: list and read sandbox files')
) AS d(effect, match, label)
WHERE NOT EXISTS (
  SELECT 1 FROM policy_rules r
  WHERE r.user_id = u.id AND r.bot_id IS NULL AND r.label = d.label
);
