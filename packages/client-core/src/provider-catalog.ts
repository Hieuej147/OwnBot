import type { ProviderId, ProviderSetting } from "@ownbot/contracts";

const providerOrder: readonly ProviderId[] = [
  "codex", "claude", "grok", "opencode", "antigravity", "cursor", "cline", "pi", "muse",
  "inception", "deepseek", "openrouter", "hermes", "kimi", "devin", "copilot", "mistral",
];

export function managedProviders(providers: readonly ProviderSetting[]) {
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  return providerOrder.flatMap((id) => {
    const provider = byId.get(id);
    return provider && provider.status !== "unavailable" ? [provider] : [];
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
  if (provider.status === "ready" && provider.signInOptional && !provider.signedIn) return "Free models available";
  return statusLabels[provider.status];
}
