INSERT INTO policy_rules (user_id, bot_id, effect, match, label)
SELECT u.id, NULL, d.effect, d.match::jsonb, d.label
FROM users u
CROSS JOIN (VALUES
  ('allow', '{"tools":["schedule_list"]}', 'default: list schedules'),
  ('ask', '{"tools":["schedule_create"]}', 'default: ask before scheduling'),
  ('ask', '{"tools":["schedule_cancel"]}', 'default: ask before cancelling schedules')
) AS d(effect, match, label)
WHERE NOT EXISTS (
  SELECT 1 FROM policy_rules r
  WHERE r.user_id = u.id AND r.bot_id IS NULL AND r.label = d.label
);
