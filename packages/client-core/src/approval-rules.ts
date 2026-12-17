import { FORGET_SECRET_TOOL, MCP_TOOL_PREFIX, ProviderToolQualifierSchema, RUN_AGENT_TOOL, SECRET_REQUEST_TOOL, storedCallTarget } from "@ownbot/contracts";

export function hostOf(value: string | undefined): string | undefined {
  try {
    if (!value) return undefined;
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password
      ? url.hostname.replace(/\.$/, "") : undefined;
  } catch { return undefined; }
}

export function alwaysAllowRule(
  call: { name: string; arguments: string; provider?: string; providerTool?: string },
  options: { handOff?: boolean; remoteApproval?: boolean },
) {
  const { name: tool, arguments: args } = storedCallTarget(call);
  if (options.handOff || options.remoteApproval || tool === FORGET_SECRET_TOOL) return;
  if (tool === RUN_AGENT_TOOL) {
    let providerTool = ProviderToolQualifierSchema.safeParse(call).data;
    if (!providerTool) {
      try { providerTool = ProviderToolQualifierSchema.safeParse(JSON.parse(args)).data; } catch { return; }
    }
    return providerTool ? { tool, host: undefined, withInterrupt: true, providerTool } : undefined;
  }
  let host: string | undefined;
  if (tool === "fetch_url") {
    try {
      const url = JSON.parse(args)?.url;
      host = typeof url === "string" ? hostOf(url) : undefined;
    } catch { return; }
    if (!host) return;
  }
  return { tool, host, withInterrupt: tool === SECRET_REQUEST_TOOL || tool === "fetch_url" || tool === "web_search" || tool.startsWith(MCP_TOOL_PREFIX) };
}
