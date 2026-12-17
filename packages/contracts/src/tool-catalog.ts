import { TASK_TOOLS } from "./tasks.ts";
import type { ProviderId } from "./providers.ts";
import { FORGET_SECRET_TOOL, LIST_SECRETS_TOOL, REQUEST_SECRET_TOOL, SECRET_REQUEST_TOOL } from "./api-keys.ts";

/** Discovery changes visibility; the named tool remains the policy, audit and effect owner. */
export const TOOL_SEARCH = "tool_search";
export const TOOL_DESCRIBE = "tool_describe";
export const TOOL_CALL = "tool_call";
export const FETCH_URL_TOOL = "fetch_url";
export const WEB_SEARCH_TOOL = "web_search";
export const SANDBOX_TOOLS = ["run_command", "list_files", "read_file", "write_file", "command_job_status", "cancel_command_job"] as const;
export type SandboxToolName = (typeof SANDBOX_TOOLS)[number];

/** Explicit provider names only: a generic search or read may be a local file operation. */
export function providerWebTool(name: string): typeof FETCH_URL_TOOL | typeof WEB_SEARCH_TOOL | undefined {
  switch (name.toLowerCase().replaceAll("_", "")) {
    case "webfetch": case "fetchurl": return FETCH_URL_TOOL;
    case "websearch": case "googlewebsearch": return WEB_SEARCH_TOOL;
  }
}

/**
 * Session-only native tools, by exact provider spelling. Claude's Agent SDK sends PreToolUse
 * hooks for subagent calls too (BaseHookInput.agent_id). Only local, built-in subagents qualify.
 * Plan-mode transitions, isolated agents and stopping background commands require a decision.
 * Codex plan updates, ACP plans and Muse todo updates arrive as notifications. ACP's generic
 * kinds do not prove a tool's effects, and Pi's tool_search can connect to MCP servers.
 */
const PROVIDER_SESSION_TOOLS: Partial<Record<ProviderId, ReadonlySet<string>>> = {
  claude: new Set(["TodoWrite", "TaskCreate", "TaskGet", "TaskList", "TaskUpdate", "TaskOutput", "ToolSearch", "Agent", "Task"]),
};
const LOCAL_CLAUDE_AGENT_FIELDS = new Set(["description", "prompt", "subagent_type", "model", "run_in_background", "name"]);

export function isProviderSessionTool(provider: ProviderId, name: string, input: Record<string, unknown>): boolean {
  if (!PROVIDER_SESSION_TOOLS[provider]?.has(name)) return false;
  if (name !== "Agent" && name !== "Task") return true;
  const agent = input.subagent_type;
  return (agent === undefined || agent === "general-purpose" || agent === "Explore" || agent === "Plan") &&
    Object.keys(input).every((key) => LOCAL_CLAUDE_AGENT_FIELDS.has(key));
}

/**
 * CLI agents use their own command and file tools on the bot's computer. API bots use the
 * corresponding OwnBot tools.
 */
export const CLI_NATIVE_TOOLS = SANDBOX_TOOLS;
export const SHARED_CLI_TOOLS: readonly string[] = [...TASK_TOOLS, "ask_user", "rename_thread", REQUEST_SECRET_TOOL, SECRET_REQUEST_TOOL, LIST_SECRETS_TOOL, FORGET_SECRET_TOOL];

export const OWNBOT_TOOL_NAMESPACES = ["ownbot", "ownbot_browser"] as const;
export type OwnBotToolNamespace = (typeof OWNBOT_TOOL_NAMESPACES)[number];

export function ownBotToolNamespace(name: string): OwnBotToolNamespace {
  return /^(?:browser_|computer_)|^request_takeover$/.test(name) ? "ownbot_browser" : "ownbot";
}

/** Provider-qualified catalog ids resolve to the same tool as the stored, unqualified id. */
export function ownBotCatalogId(id: string): string {
  const dot = id.indexOf(".");
  if (dot < 0) return id;
  const name = id.slice(dot + 1);
  return id.slice(0, dot) === ownBotToolNamespace(name) ? name : id;
}

/** Legacy names retained for policy rows and stored transcripts; new runs use the shared catalog. */
export const CONNECTORS_SEARCH_TOOL = "connectors_search_tools";
export const CONNECTORS_LOAD_TOOL = "connectors_load_tool";
export const CONNECTORS_EXECUTE_TOOL = "connectors_execute_tool";

/**
 * The call a stored tool call stands for: an execute wrapper's call is the tool it names with the
 * arguments it holds, which is what was decided, approved and recorded; any other call is itself.
 * Malformed wrapper arguments stay as they are: they name no tool, so they match no effect.
 */
export function storedCallTarget(call: { name: string; arguments: string }): { name: string; arguments: string } {
  // Old transcripts and outstanding approvals still contain the connector-only envelope.
  if (call.name !== CONNECTORS_EXECUTE_TOOL && call.name !== TOOL_CALL) return call;
  let parsed: unknown;
  try {
    parsed = JSON.parse(call.arguments);
  } catch {
    return call;
  }
  if (typeof parsed !== "object" || parsed === null) return call;
  const { id, arguments: inner } = parsed as { id?: unknown; arguments?: unknown };
  if (typeof id !== "string" || typeof inner !== "object" || inner === null || Array.isArray(inner)) return call;
  return { name: call.name === TOOL_CALL ? ownBotCatalogId(id) : id, arguments: JSON.stringify(inner) };
}
