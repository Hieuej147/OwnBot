import type { ProviderId, ProviderSetting, WorkspaceProvider } from "@ownbot/contracts";

/** Use the resolved access reported by the host for workspace bot choices. */
export function workspaceBotProviderIds(providers: readonly WorkspaceProvider[]): ProviderId[] {
  return providers.filter(({ access }) => access === "host" || access === "shared" || access === "own_sign_in" ||
    access === "owner_subscription" || access === "owner_api_key").map(({ id }) => id);
}

const providerOrder: readonly ProviderId[] = [
  "codex", "claude", "grok", "opencode", "antigravity", "cursor", "cline", "pi", "muse",
  "inception", "deepseek", "openrouter", "hermes", "kimi", "devin", "copilot", "mistral",
];

export function managedProviders(providers: readonly ProviderSetting[]) {
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  return providerOrder.flatMap((id) => {
    const provider = byId.get(id);
    return provider && (provider.status !== "unavailable" || provider.gatewaySignIn) ? [provider] : [];
  });
}

export function isConnected(provider: ProviderSetting) {
  return (provider.status === "ready" || provider.status === "rate_limited") &&
    (!provider.signInOptional || provider.signedIn === true);
}

const statusLabels: Record<ProviderSetting["status"], string> = {
  unavailable: "Unavailable",
  not_installed: "Not installed",
  signed_out: "Signed out",
  connecting: "Connecting",
  ready: "Ready",
  rate_limited: "Rate limited",
};

export function providerStatus(provider: ProviderSetting) {
  if (provider.status === "unavailable" && provider.gatewaySignIn) {
    const { state } = provider.gatewaySignIn;
    if (state === "ready") return "Gateway connected";
    if (state === "connecting") return "Connecting to gateway";
    if (state === "needs_reconnect") return "Gateway reconnect needed";
    return "Gateway sign-in";
  }
  if (provider.status === "ready" && provider.signInOptional && !provider.signedIn) return "Free models available";
  return statusLabels[provider.status];
}
