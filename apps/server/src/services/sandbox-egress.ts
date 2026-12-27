import { DEFAULT_EGRESS, type SandboxEgress, type SandboxEgressBody, effectiveEgressPolicy, splitByCeiling } from "@ownbot/contracts";
import { type BotSandboxEgressRow, type Db, getBotForUser, getBotSandboxEgress, getMemberWebAccess, putBotSandboxEgress, putBotWebAccess } from "@ownbot/db";
import { logEvent } from "@ownbot/runner/logging/logger.ts";
import type { SandboxLifecycle } from "@ownbot/runner/sandbox/lifecycle.ts";
import { AuthRequestError } from "../auth/errors.ts";

export type SandboxEgressErrorCode = "not_found" | "bot_archived" | "sandbox_stop_failed" | "web_visits_unavailable";

/** A refusal of the sandbox network API; http/errors answers it. not_found covers another user's bot too. */
export class SandboxEgressError extends Error {
  constructor(readonly code: SandboxEgressErrorCode) {
    super(code);
    this.name = "SandboxEgressError";
  }
}

export interface SandboxEgressServiceDeps {
  db: Db;
  /** The operator's ceiling (SANDBOX_EGRESS_ALLOWED_HOSTS). */
  ceiling: ReadonlySet<string>;
  /** Whether this server runs a sandbox (SANDBOX_PROVIDER is not none). */
  available: boolean;
  /** Removes a bot’s computer when its network policy changes. */
  sandbox?: Pick<SandboxLifecycle, "removeNow">;
}

export type SandboxEgressService = ReturnType<typeof createSandboxEgressService>;

/**
 * A bot's sandbox network allowlist: the owner's exact hosts, what
 * the operator's ceiling leaves of them, and whether it is on. Only the owner reads or changes it
 * (any other bot id is not_found); the model never can. A change bumps the revision and is audited.
 */
export function createSandboxEgressService({ db, ceiling, available, sandbox }: SandboxEgressServiceDeps) {
  const view = (row: Pick<BotSandboxEgressRow, "enabled" | "hosts" | "revision"> & { updatedAt: Date | null }, webAccess: boolean, maySetWebAccess?: boolean): SandboxEgress => {
    const { allowed, blocked } = splitByCeiling(row.hosts, ceiling);
    return {
      available,
      webAccess: maySetWebAccess === false ? false : webAccess,
      ...(maySetWebAccess === undefined ? {} : { maySetWebAccess }),
      enabled: row.enabled,
      hosts: [...row.hosts],
      revision: row.revision,
      effectiveHosts: row.enabled ? allowed : [],
      blockedByOperator: blocked,
      updatedAt: row.updatedAt?.toISOString() ?? null,
    };
  };

  const requireOwned = async (userId: string, botId: string) => {
    const bot = await getBotForUser(db, { botId, userId });
    if (!bot) throw new SandboxEgressError("not_found");
    return bot;
  };

  const maySet = (bot: Awaited<ReturnType<typeof requireOwned>>) =>
    bot.memberPrivate ? getMemberWebAccess(db, bot.userId) : undefined;

  return {
    /** Before a body is read: another user's bot is not_found whatever the body says. */
    requireOwned,

    async get(userId: string, botId: string): Promise<SandboxEgress> {
      const bot = await requireOwned(userId, botId);
      const row = await getBotSandboxEgress(db, { userId, botId });
      return view(row ?? { ...DEFAULT_EGRESS, updatedAt: null }, bot.webAccess, await maySet(bot));
    },

    async setWebAccess(userId: string, botId: string, webAccess: boolean): Promise<SandboxEgress> {
      const result = await putBotWebAccess(db, { userId, botId, webAccess });
      if (result.status === "forbidden") throw new AuthRequestError("forbidden");
      if (result.status !== "saved") throw new SandboxEgressError(result.status);
      if (result.generation !== undefined && sandbox) {
        const removed = await sandbox.removeNow({ userId, botId, revokeGeneration: result.generation }).catch(() => "failed");
        if (removed === "failed") throw new SandboxEgressError("sandbox_stop_failed");
      }
      const bot = await requireOwned(userId, botId);
      const row = await getBotSandboxEgress(db, { userId, botId });
      return view(row ?? { ...DEFAULT_EGRESS, updatedAt: null }, bot.webAccess, await maySet(bot));
    },

    async put(userId: string, botId: string, body: SandboxEgressBody): Promise<SandboxEgress> {
      const result = await putBotSandboxEgress(db, { userId, botId, enabled: body.enabled, hosts: body.hosts });
      if (result.status !== "saved") throw new SandboxEgressError(result.status);
      // A change of what the proxy enforces removes the bot's idle computer now (its proxy and every
      // tunnel with it), not only at its next operation. A busy one is left: its next operation
      // replaces the proxy. The save is committed either way, so a failed removal never fails the
      // request: it is logged, and the computer still gets the new proxy at its next operation.
      if (result.changed && sandbox) {
        const before = effectiveEgressPolicy(result.previous ?? DEFAULT_EGRESS, ceiling).hosts;
        const after = effectiveEgressPolicy(result.row, ceiling).hosts;
        if (JSON.stringify(before) !== JSON.stringify(after)) {
          await sandbox.removeNow({ userId, botId }).catch((error: unknown) => {
            logEvent({ event: "sandbox.remove_failed", botId, errorName: error instanceof Error ? error.name : typeof error });
          });
        }
      }
      const bot = await requireOwned(userId, botId);
      return view(result.row, bot.webAccess, await maySet(bot));
    },
  };
}
