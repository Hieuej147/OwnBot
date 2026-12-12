INSERT INTO policy_rules (user_id, bot_id, effect, match, label)
SELECT u.id, NULL, 'allow', '{"tools":["connectors_search_tools","connectors_load_tool"]}'::jsonb, 'default: browse connector tools'
FROM users u
WHERE NOT EXISTS (
  SELECT 1 FROM policy_rules r
  WHERE r.user_id = u.id AND r.bot_id IS NULL AND r.label = 'default: browse connector tools'
);
