-- Custom SQL migration file, put your code below! --
-- Default policy rules for every existing user: the same two rules as
-- DEFAULT_POLICY_RULES in packages/db/src/repos/policy.ts, which ensureDefaultPolicy gives new users.
-- Both apply to all the user's bots (bot_id null) and match one tool by its exact name, so a tool
-- added later is not allowed by them. Without them every action is denied (no policy).
-- INSERT only, idempotent: a rule is added only when the user has no all-bots rule with its label,
-- so a second run adds nothing and a user's own rules are never touched.
INSERT INTO policy_rules (user_id, bot_id, effect, match, label)
SELECT u.id, NULL, d.effect, d.match, d.label
FROM users u
CROSS JOIN (VALUES
  ('allow', '{"tools":["get_current_time"]}'::jsonb, 'default: read the time'),
  ('ask', '{"tools":["rename_thread"]}'::jsonb, 'default: ask before renaming')
) AS d(effect, match, label)
WHERE NOT EXISTS (
  SELECT 1 FROM policy_rules r
  WHERE r.user_id = u.id AND r.bot_id IS NULL AND r.label = d.label
);
