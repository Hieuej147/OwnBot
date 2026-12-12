-- Custom SQL migration file, put your code below! --
-- Default policy rule for every existing user: the same rule as the
-- "default: ask before fetching" entry of DEFAULT_POLICY_RULES in packages/db/src/repos/policy.ts,
-- which ensureDefaultPolicy gives new users. It applies to all the user's bots (bot_id null) and
-- matches only fetch_url, so reading a web page asks a person first. Without it the tool is denied
-- by default ("no rule allows it") and never offered to a model.
-- INSERT only, idempotent: added only when the user has no all-bots rule with its label, so a
-- second run adds nothing and a user's own rules are never touched.
INSERT INTO policy_rules (user_id, bot_id, effect, match, label)
SELECT u.id, NULL, 'ask', '{"tools":["fetch_url"]}'::jsonb, 'default: ask before fetching'
FROM users u
WHERE NOT EXISTS (
  SELECT 1 FROM policy_rules r
  WHERE r.user_id = u.id AND r.bot_id IS NULL AND r.label = 'default: ask before fetching'
);
