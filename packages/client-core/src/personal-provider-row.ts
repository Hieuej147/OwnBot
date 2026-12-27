import { WORKSPACE_PROVIDER_ACCESS_LABELS, type WorkspaceProvider } from "@ownbot/contracts";
import { ownerUsageText } from "./owner-provider-usage.ts";

/**
 * What a member's row for a provider they can sign in to shows. Their own ready account wins, as in
 * the server's access order; until then an owner grant serves their runs and connecting stays possible.
 */
export function personalProviderRow(provider: WorkspaceProvider, flowState?: "connecting" | "ready" | "failed") {
  const connected = provider.personal === "ready" || flowState === "ready";
  const connecting = flowState === "connecting";
  const granted = !connected && !connecting && (provider.access === "owner_subscription" || provider.access === "owner_api_key" || provider.access === "shared");
  const usage = provider.access === "shared" ? provider.sharedUsage : provider.ownerUsage;
  return {
    connected, connecting, granted,
    status: connected ? "Signed in" : connecting ? "Signing in" : granted ? WORKSPACE_PROVIDER_ACCESS_LABELS[provider.access] : "Signed out",
    connectLabel: provider.personal === "connecting" ? "Resume sign-in" : granted ? "Use my own account" : "Connect account",
    usage: granted && usage ? ownerUsageText(usage) : undefined,
  };
}
