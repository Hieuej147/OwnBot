import {
  SHARED_PROVIDER_ACCESS, SharedProviderQuotaSchema, type BotAccessLevel, type BotRecord, type HostAccessResponse, type ProviderId, type SharedProviderQuota,
} from "@ownbot/contracts";
import { providerUsageQuotaInput } from "@ownbot/client-core";
import { HostResponseError } from "../api/json";

export type MemberBotChoice = { id: string; name: string; level: BotAccessLevel; note?: string; locked: boolean };

/**
 * The host's bots a member can be given, with their current level. A provider CLI bot runs on the
 * owner's Team key, so only the owner can grant it, after accepting the provider terms.
 */
export function memberBotChoices(bots: readonly BotRecord[], access: HostAccessResponse, { owner, acknowledged }: { owner: boolean; acknowledged: boolean }): MemberBotChoice[] {
  return bots.filter((bot) => !bot.memberPrivate).map((bot) => {
    const provider = bot.runtime.kind === "cli" ? bot.runtime.provider : null;
    const shared = provider ? SHARED_PROVIDER_ACCESS[provider] : null;
    const level = access.botLevels.find(({ botId }) => botId === bot.id)?.level ?? (access.bots.includes(bot.id) ? "chat" : "none");
    const note = provider && !shared ? "Sharing unavailable" : shared && owner ? shared.terms : undefined;
    return { id: bot.id, name: bot.name, level, ...(note ? { note } : {}), locked: !!provider && (!owner || !acknowledged || !shared) };
  });
}

/** Empty means no limit; anything else must pass the shared quota schema. */
export function teamKeyQuota(provider: ProviderId, fields: { daily: string; concurrent: string; tokens: string; cost: string }): SharedProviderQuota | undefined {
  const limit = (text: string) => text.trim() === "" ? null : Number(text);
  const quota = SharedProviderQuotaSchema.safeParse({
    dailyRunLimit: limit(fields.daily), concurrentRunLimit: limit(fields.concurrent), ...providerUsageQuotaInput(provider, fields.tokens, fields.cost),
  });
  return quota.success ? quota.data : undefined;
}

/** Whether a failed leave still removed the caller: the host revoked access but is still cleaning up. */
export const leftHost = (error: unknown) => error instanceof HostResponseError && error.status === 503 && error.code === "offboarding_cleanup_pending";
