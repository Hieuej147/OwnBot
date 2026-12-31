import { OwnerGatewayProviderSchema, PERSONAL_SIGN_IN_PROVIDERS, supportsSharedProvider, type OwnerProviderMode, type ProviderId, type WorkspaceProviderAccess } from "@ownbot/contracts";
import { getOwnerProviderGrant, getPersonalGatewaySelection, getProviderAccount, hasMemberProvider, hasSharedCliAccess, type Db, type DbTransaction } from "@ownbot/db";
import { modelGatewayDeployment, modelGatewayEnabled } from "./model-gateway.ts";
import type { RunExecutorDeps } from "./run-executor.ts";

type BotProviderScope = { botId: string; restricted?: boolean; workspacePrivate?: boolean; allowShared?: boolean };
type ProviderSelection =
  | { access: OwnerProviderMode; model: string | null }
  | { access: Exclude<WorkspaceProviderAccess, OwnerProviderMode>; model?: undefined };

async function ownerGrant(db: Db | DbTransaction, userId: string, provider: ProviderId) {
  const gatewayProvider = OwnerGatewayProviderSchema.safeParse(provider);
  if (modelGatewayEnabled() && gatewayProvider.success) return getOwnerProviderGrant(db, userId, gatewayProvider.data);
}

async function hasPersonalHome(db: Db | DbTransaction, userId: string, provider: ProviderId) {
  return PERSONAL_SIGN_IN_PROVIDERS.includes(provider) && (await getProviderAccount(db, { userId, provider }))?.state === "ready";
}

/** Resolves credential access independently of which providers may be configured on a bot. */
export async function resolveProviderSelection(
  deps: Pick<RunExecutorDeps, "db" | "cliOwner">,
  userId: string,
  provider: ProviderId,
  bot?: BotProviderScope,
): Promise<ProviderSelection> {
  if (!bot?.restricted && await deps.cliOwner?.(userId)) return { access: "host" };
  if ((!bot || bot.workspacePrivate) && await hasPersonalHome(deps.db, userId, provider)) return { access: "own_sign_in" };
  const grant = await ownerGrant(deps.db, userId, provider);
  if (grant) return { access: grant.mode, model: grant.model };
  if (modelGatewayEnabled() && supportsSharedProvider(provider)) {
    if (bot ? bot.allowShared !== false && await hasSharedCliAccess(deps.db, { userId, botId: bot.botId }, provider)
      : await hasMemberProvider(deps.db, provider)) return { access: "shared" };
  }
  return { access: "unavailable" };
}

export async function resolveProviderAccess(...args: Parameters<typeof resolveProviderSelection>) {
  return (await resolveProviderSelection(...args)).access;
}

/** Ignore model writes that would only be usable through the current owner grant. */
export async function hasOwnerModelLock(db: Db | DbTransaction, userId: string, provider: ProviderId, workspacePrivate: boolean) {
  if (!await ownerGrant(db, userId, provider)) return false;
  const deployment = modelGatewayDeployment();
  if (deployment !== undefined && await getPersonalGatewaySelection(db, { userId, provider }, deployment)) return false;
  return !(workspacePrivate && await hasPersonalHome(db, userId, provider));
}
