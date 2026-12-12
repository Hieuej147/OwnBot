-- Discovery only reads the run's authorized registry. Execution remains the original tool's action.
-- Preserve existing rules, including a user-authored rule with the same label.
INSERT INTO policy_rules (user_id, bot_id, effect, match, label)
SELECT id, NULL, 'allow', '{"tools":["tool_search","tool_describe"]}'::jsonb, 'default: browse tools'
FROM users u
WHERE NOT EXISTS (
  SELECT 1 FROM policy_rules r
  WHERE r.user_id = u.id AND r.bot_id IS NULL AND r.label = 'default: browse tools'
);
