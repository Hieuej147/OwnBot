-- Custom SQL migration file, put your code below! --
-- Default policy rule for every existing user: the same rule as the
-- "default: start provider sessions" entry of DEFAULT_POLICY_RULES in packages/db/src/repos/policy.ts.
-- It matches only the reserved action provider_session, so a CLI bot can start its provider in its
-- sandbox under the "rules" default; every native tool of the CLI is still decided on its own.
-- INSERT only, idempotent: a user who already has an all-bots rule with this label gets nothing.
INSERT INTO policy_rules (user_id, bot_id, effect, match, label)
SELECT u.id, NULL, 'allow', '{"tools":["provider_session"]}'::jsonb, 'default: start provider sessions'
FROM users u
WHERE NOT EXISTS (
  SELECT 1 FROM policy_rules r
  WHERE r.user_id = u.id AND r.bot_id IS NULL AND r.label = 'default: start provider sessions'
);
