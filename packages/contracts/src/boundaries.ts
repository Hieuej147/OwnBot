import { z } from "zod";

/**
 * Boundaries (OpenBot): the deployment's "Bots may never" rules, set by an administrator, checked
 * before anything else. enforce: a matching rule refuses the action. trial: a matching rule is
 * recorded on the action's audit row and the action goes on, so a rule can be tried on live work.
 */
export const BOUNDARY_MODES = ["enforce", "trial"] as const;
export type BoundaryMode = (typeof BOUNDARY_MODES)[number];

export const BOUNDARY_LABEL_MAX_LENGTH = 200;
export const BOUNDARY_EXPRESSION_MAX_LENGTH = 2_000;
/** How many Boundaries rules a deployment keeps; each is evaluated for every action. */
export const BOUNDARY_RULES_MAX = 100;
/** How many recorded actions "Test first" replays a rule against (OpenBot: 500). */
export const BOUNDARY_DRY_RUN_ROWS = 500;

/** A rule as stored: a CEL expression that is true for the actions bots may never take. */
export interface BoundaryRule {
  id: string;
  label: string;
  expression: string;
}

export interface BoundaryPolicy {
  mode: BoundaryMode;
  rules: readonly BoundaryRule[];
}

/**
 * The fields a Boundaries rule can name. Every field is always present (an empty string when the
 * action has none), so a rule about pages evaluates to false for a command instead of failing.
 * `contains(a, b)` and `matches(a, pattern)` compare without regard to case.
 */
export const BOUNDARY_FIELDS = [
  { name: "tool.name", about: "The tool the bot calls, e.g. run_command, fetch_url, write_file, run_agent_tool (provider permission)." },
  { name: "intent", about: "read, write, fetch or execute." },
  { name: "bot.id", about: "The acting bot." },
  { name: "actor.id", about: "The person whose bot it is." },
  { name: "initiator.kind", about: "person, routine or bot: what started the run." },
  { name: "page.host", about: "The host a fetch or a remote agent call goes to." },
  { name: "mcp.server", about: "The MCP server of an MCP tool." },
  { name: "composio.toolkit", about: "The toolkit of a Composio tool." },
  { name: "file.path", about: "A sandbox file tool's path in the bot's workspace." },
  { name: "file.name", about: "The last part of file.path." },
  { name: "file.extension", about: "Without the dot, lower case; empty when there is none." },
  { name: "command", about: "The command line run_command is about to run." },
] as const;

/** Rules offered with one click, each with what it costs (OpenBot presets). */
export const BOUNDARY_PRESETS = [
  {
    label: "No commands on the bot's computer",
    expression: 'tool.name == "run_command"',
    cost: "Installs and scripts stop too; file tools still work.",
  },
  {
    label: "No commands while nobody is watching",
    expression: 'initiator.kind == "routine" && tool.name == "run_command"',
    cost: "Only routines; a person's own chat can still run commands.",
  },
  {
    label: "Block unclassified provider tools",
    expression: 'tool.name == "run_agent_tool"',
    cost: "Provider tools that would need a generic permission card are refused.",
  },
  {
    label: "Never delete recursively",
    expression: 'contains(command, "rm -rf")',
    cost: "A filter, not a wall: a command can be written many ways.",
  },
  {
    label: "Never write .env files",
    expression: 'tool.name == "write_file" && (file.name == ".env" || file.extension == "env")',
    cost: "Only the bot's own workspace; a command can still write one.",
  },
] as const;

const LabelSchema = z.string().trim().min(1).max(BOUNDARY_LABEL_MAX_LENGTH);
const ExpressionSchema = z.string().trim().min(1).max(BOUNDARY_EXPRESSION_MAX_LENGTH);

export const BoundaryRuleRowSchema = z.object({
  id: z.string().uuid(),
  label: z.string(),
  expression: z.string(),
  createdAt: z.string().datetime(),
});
export type BoundaryRuleRow = z.infer<typeof BoundaryRuleRowSchema>;

export const BoundariesResponseSchema = z.object({
  mode: z.enum(BOUNDARY_MODES),
  rules: z.array(BoundaryRuleRowSchema),
});
export type BoundariesResponse = z.infer<typeof BoundariesResponseSchema>;

export const UpdateBoundaryModeBodySchema = z.object({ mode: z.enum(BOUNDARY_MODES) }).strict();
export const CreateBoundaryRuleBodySchema = z.object({ label: LabelSchema, expression: ExpressionSchema }).strict();
export type CreateBoundaryRuleBody = z.infer<typeof CreateBoundaryRuleBodySchema>;
export const BoundaryRuleResponseSchema = z.object({ rule: BoundaryRuleRowSchema });

/** "Test first": what a rule would have refused among recently recorded actions; nothing is saved. */
export const BoundaryDryRunBodySchema = z.object({ expression: ExpressionSchema }).strict();
export const BoundaryDryRunResponseSchema = z.object({
  /** Recorded actions replayed (at most BOUNDARY_DRY_RUN_ROWS). */
  checked: z.number().int().nonnegative(),
  wouldRefuse: z.number().int().nonnegative(),
  /** The expression does not evaluate to true or false: as a rule it would refuse everything. */
  broken: z.boolean(),
  examples: z.array(z.object({ id: z.string().uuid(), action: z.string(), botId: z.string().uuid().nullable(), createdAt: z.string().datetime() })).max(10),
});
export type BoundaryDryRunResponse = z.infer<typeof BoundaryDryRunResponseSchema>;
