import { OwnerGatewayProviderSchema, PERSONAL_SIGN_IN_PROVIDERS, supportsSharedProvider, type ProviderId, type WorkspaceProviderAccess } from "@ownbot/contracts";
import { getOwnerProviderGrant, getProviderAccount, hasMemberProvider, hasSharedCliAccess } from "@ownbot/db";
import { modelGatewayEnabled } from "./model-gateway.ts";
import type { RunExecutorDeps } from "./run-executor.ts";

/** Resolves credential access independently of which providers may be configured on a bot. */
export async function resolveProviderAccess(
  deps: Pick<RunExecutorDeps, "db" | "cliOwner">,
  userId: string,
  provider: ProviderId,
  bot?: { botId: string; restricted?: boolean; workspacePrivate?: boolean; allowShared?: boolean },
): Promise<WorkspaceProviderAccess> {
  if (!bot?.restricted && await deps.cliOwner?.(userId)) return "host";
  if (PERSONAL_SIGN_IN_PROVIDERS.includes(provider) && (!bot || bot.workspacePrivate) && (await getProviderAccount(deps.db, { userId, provider }))?.state === "ready") return "own_sign_in";
  // A member the owner granted uses the owner's account through the model gateway.
  const gatewayProvider = OwnerGatewayProviderSchema.safeParse(provider);
  if (modelGatewayEnabled() && gatewayProvider.success) {
    const grant = await getOwnerProviderGrant(deps.db, userId, gatewayProvider.data);
    if (grant) return grant.mode;
  }
  if (!supportsSharedProvider(provider)) return "unavailable";
  if (bot && !bot.workspacePrivate && bot.allowShared !== false && await hasSharedCliAccess(deps.db, { userId, botId: bot.botId }, provider)) return "shared";
  // Private computers can be opened by their owners. Host keys stay on the existing shared-bot path.
  if (!bot && await hasMemberProvider(deps.db, provider)) return "pending";
  return "unavailable";
}
