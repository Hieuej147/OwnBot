INSERT INTO policy_rules (user_id, bot_id, effect, match, label)
SELECT u.id, NULL, 'ask', '{"tools":["web_search"]}'::jsonb, 'default: ask before searching'
FROM users u
WHERE NOT EXISTS (
  SELECT 1 FROM policy_rules r
  WHERE r.user_id = u.id AND r.bot_id IS NULL AND r.label = 'default: ask before searching'
);
