// OwnBot's extension for Pi, loaded with `pi --mode rpc --extension <this file>`
// in the bot's agent computer. Pi runs it again when it switches sessions, so what it reads from the
// environment stays in a process slot. It:
// - adds OwnBot's MCP servers (the computer's relay: OWNBOT_MCP_URL / OWNBOT_MCP_TOKEN);
// - asks before each tool that is not OwnBot's own (OwnBot's are governed where the bridge runs
//   them) with an RPC confirm titled "ownbot.permission", whose message is {tool, input} as JSON;
//   the worker governs it and answers, and an unanswered or refused call is blocked;
// - registers the key-only providers that run on Pi (OWNBOT_PI_PROVIDER, key in OWNBOT_PI_KEY).
// The variables are removed from the environment before a tool can start a process.

import { OWNBOT_TOOL_NAMESPACES } from "../../../packages/contracts/src/tool-catalog.ts";

export const PERMISSION_TITLE = "ownbot.permission";

interface Settings { mcpUrl?: string; mcpToken?: string; provider?: string; key?: string }

/** A key as a literal: Pi reads a leading `!` as a command and `$` as an environment reference. */
export function literalKey(key: string): string {
  const escaped = key.replaceAll("$", "$$$$");
  return escaped.startsWith("!") ? `$${escaped}` : escaped;
}

function settings(): Settings {
  const slot = Symbol.for("ownbot.pi.settings");
  const scope = globalThis as unknown as Record<symbol, Settings | undefined>;
  if (!scope[slot]) {
    const env = process.env;
    scope[slot] = { mcpUrl: env.OWNBOT_MCP_URL, mcpToken: env.OWNBOT_MCP_TOKEN, provider: env.OWNBOT_PI_PROVIDER, key: env.OWNBOT_PI_KEY };
    for (const name of ["OWNBOT_MCP_URL", "OWNBOT_MCP_TOKEN", "OWNBOT_PI_PROVIDER", "OWNBOT_PI_KEY"]) delete env[name];
  }
  return scope[slot];
}

const inceptionModel = (id: string, name: string, contextWindow: number, maxTokens: number) => ({
  id, name, reasoning: true, input: ["text"], contextWindow, maxTokens,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});

// Pi's extension API has no types in this image: the calls below are the documented ones
// (Pi v1.1.0, docs/extensions.md: registerMcpServer, registerProvider, on("tool_call")).
export default function ownbot(pi: any): void {
  const { mcpUrl, mcpToken, provider, key } = settings();
  if (mcpUrl && mcpToken) {
    for (const name of OWNBOT_TOOL_NAMESPACES) {
      pi.registerMcpServer(name, { url: `${mcpUrl}/${name}`, headers: { Authorization: `Bearer ${mcpToken}` }, exposure: "direct" });
    }
  }
  if (key) {
    const apiKey = literalKey(key);
    if (provider === "inception") {
      // Inception serves Mercury over OpenAI chat completions; Pi has no built-in provider for it.
      pi.registerProvider("inception", {
        baseUrl: "https://api.inceptionlabs.ai/v1", api: "openai-completions", apiKey,
        models: [inceptionModel("mercury-3", "Mercury 3", 1_000_000, 131_072), inceptionModel("mercury-2", "Mercury 2", 128_000, 50_000)],
      });
    } else if (provider === "deepseek" || provider === "openrouter") {
      // Pi's built-in provider with the key only: its models and endpoint stay Pi's.
      pi.registerProvider(provider, { apiKey });
    }
  }
  pi.on("tool_call", async (event: any, ctx: any) => {
    if (typeof event.toolName === "string" && OWNBOT_TOOL_NAMESPACES.some((name) => event.toolName.startsWith(`mcp__${name}__`))) return undefined;
    const allowed = ctx.hasUI === true && await ctx.ui.confirm(PERMISSION_TITLE, JSON.stringify({
      tool: event.toolName, input: event.input ?? {}, toolCallId: event.toolCallId,
    }));
    if (allowed !== true) return { block: true, reason: `${String(event.toolName)} was not approved` };
    if (event.toolName === "bash") {
      const command = event.input?.command;
      if (typeof command !== "string") return { block: true, reason: "Invalid Bash command" };
      // Pi runs the mutated input. Give its outer shell only a literal argument and replace it with the jail.
      event.input.command = `exec /opt/ownbot/bin/jailed-bash -c '${command.replaceAll("'", "'\\''")}'`;
    }
    return undefined;
  });
}
