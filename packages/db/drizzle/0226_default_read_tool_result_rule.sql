-- Custom SQL migration file, put your code below! --
-- Default policy rule for every existing user: the same rule as the
-- "default: read shortened tool results" entry of DEFAULT_POLICY_RULES in packages/db/src/repos/policy.ts.
-- read_tool_result only pages through a result the same run already received, so it reads nothing new.
-- INSERT only, idempotent: a user who already has an all-bots rule with this label gets nothing.
INSERT INTO policy_rules (user_id, bot_id, effect, match, label)
SELECT u.id, NULL, 'allow', '{"tools":["read_tool_result"]}'::jsonb, 'default: read shortened tool results'
FROM users u
WHERE NOT EXISTS (
  SELECT 1 FROM policy_rules r
  WHERE r.user_id = u.id AND r.bot_id IS NULL AND r.label = 'default: read shortened tool results'
);
