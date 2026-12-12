-- Custom SQL migration file, put your code below! --
-- Boundaries and Approvals (GOV1), as 0092: adding an MCP server or connecting a Composio app no
-- longer adds a rule that asks before every one of its tools (the strictest rule wins, so that rule
-- would also outrank every "Always allow" given for one of them). The rules those flows added are
-- removed, exactly as they were written: every bot, "ask", one server or toolkit, and the label
-- the flow gave it. A rule the person changed or wrote is kept.
DELETE FROM policy_rules r
WHERE r.bot_id IS NULL
  AND r.effect = 'ask'
  AND (
    (r.label = 'mcp: ask before ' || (r.match -> 'servers' ->> 0)
      AND r.match = jsonb_build_object('servers', jsonb_build_array(r.match -> 'servers' ->> 0)))
    OR
    (r.label = 'composio: ask before ' || (r.match -> 'composioToolkits' ->> 0)
      AND r.match = jsonb_build_object('composioToolkits', jsonb_build_array(r.match -> 'composioToolkits' ->> 0)))
  );
