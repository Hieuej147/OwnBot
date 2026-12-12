-- Custom SQL migration file, put your code below! --
-- Default policy rule for every existing user: the same rule as the
-- "default: dial remote agents" entry of DEFAULT_POLICY_RULES in packages/db/src/repos/policy.ts,
-- which ensureDefaultPolicy gives new users. It applies to all the user's bots (bot_id null) and
-- matches only the reserved action remote_agent, so dialling a bot's external AG-UI endpoint is
-- allowed by default while every tool stays as before. Without it every remote run is refused.
-- INSERT only, idempotent: added only when the user has no all-bots rule with its label, so a
-- second run adds nothing and a user's own rules are never touched.
INSERT INTO policy_rules (user_id, bot_id, effect, match, label)
SELECT u.id, NULL, 'allow', '{"tools":["remote_agent"]}'::jsonb, 'default: dial remote agents'
FROM users u
WHERE NOT EXISTS (
  SELECT 1 FROM policy_rules r
  WHERE r.user_id = u.id AND r.bot_id IS NULL AND r.label = 'default: dial remote agents'
);
