# Approvals and boundaries

Decide which actions a bot may take, which it should ask about, and which it must hand back to you. The host evaluates policy before it executes an action.

## Choose the host fallback

| `TOOL_POLICY_MODE` | When a call reaches the final fallback |
| --- | --- |
| `always_allow` | Allow. This is the default. |
| `rules` | Deny unless an earlier policy layer decides the call. |

Both modes evaluate boundaries, built-in safety checks, team and personal rules, command settings, and any applicable review. Eligible effectful host calls from external agents ask by default. Some built-in tools also ask by default, including sharing computer files, sending a semantic memory query, and saving skill revisions. Explicit rules can decide a call before its fallback.

External agents use a limited set of OwnBot tools. Their service authorizes its own commands, files, browser work, and other native tools. See [Remote agents](remote-agents.md#use-ownbot-tools).

## Set team and personal rules

Use **Admin → Approvals** to set team rules, decide whether personal rules apply, cap computer commands, or require review. Use your personal **Settings → Approvals** and a bot’s permissions to choose how it acts on your behalf.

| Rule effect | What it does |
| --- | --- |
| Allow | Allows the matching action when earlier checks permit it. |
| Pre-approved | Allows when the reviewer confirms the person requested that exact action in the current run. Otherwise it asks. |
| Ask | Waits for an answer before execution. |
| Hand off | Gives the action to the person. |
| Deny | Refuses the action. |

When multiple team or personal rules apply, the strictest match wins. A team cap can make computer commands stricter. Personal settings default to asking about computer commands, with **Ask before making changes** and auto-review off. A team can require auto-review. The reviewer can ask for approval or hand off an action, and an unavailable reviewer fails closed when its verdict is required.

## Add a boundary

1. Open **Admin → Boundaries**. Add a label and a boolean CEL expression.
2. Run the dry run to see how the expression matches recent audit data.
3. Choose **Trial** to record matches while the other rules decide. Choose **Enforce** to refuse matching actions before they execute. Enforce is the default.
4. Open **Admin → Audit** to check which boundary matched a call.

A true expression matches. The evaluator also treats a broken stored rule as a match. Save a valid expression before enabling it. An absent target field is represented by an empty string.

| To match | Example expression |
| --- | --- |
| A particular site | `page.host == "files.example.com"` |
| One MCP server slug | `mcp.server == "sample"` |
| Shell calls | `tool.name == "run_command"` |
| A file extension | `file.extension == "csv"` |

Other fields include `intent`, `bot.id`, `actor.id`, `initiator.kind`, `composio.toolkit`, `file.path`, `file.name`, and `command`. Boundary rules are host-wide.

## Answer an approval

Open the approval card in the thread or the waiting item in the app. Review the tool, target, and proposed action. For a web fetch the card shows the destination origin. For a message to another bot or group it shows the recipients, the text, and any attached files. **Needs you** lists waiting items from all your chats, including routine completions to confirm. Approve a single call, deny it, or use the handoff flow if the action is assigned to you. The default approval lifetime is 24 hours. OwnBot checks expiration when a later answer or message arrives.

When **Always allow** is available, it saves a personal allow rule for that bot and the eligible tool. For a named provider tool such as **Claude · ToolSearch**, the rule applies to that bot, provider, and exact tool name. Unnamed provider requests still ask by default. The next matching call still goes through current policy and authorization. A broader team restriction or enforced boundary can still decide it. Change or remove the saved rule in the bot’s permissions.

## Inspect the audit trail

Use your audit view for your actions or **Admin → Audit** for the deployment. Records include the actor and bot, action target, decision, decision source, and matching rule when present. The gateway writes the decision before invoking an allowed action. It records execution failures separately.

The effect ledger in Postgres tracks effectful tool calls by their identity and arguments fingerprint. It can return a stored result for the same call, reject incompatible replay, and mark an outcome uncertain if execution was interrupted. Approval replay still checks the original call and current policy. See [Architecture](overview.md#runs-tools-and-approvals).
