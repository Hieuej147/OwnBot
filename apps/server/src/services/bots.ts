import type { BotRecord, BotRunActivity, CreateBotBody, ThreadRunActivity, UpdateBotBody } from "@ownbot/contracts";
import {
  type Bot,
  type BotFields,
  type Db,
  type DbTransaction,
  type ThreadRunActivityRow,
  archiveBot,
  createBot,
  getAccessibleBot,
  getSecretRecord,
  liftBotRestriction,
  listBotActivity,
  listThreadRunActivity,
  listRunActivityDetails,
  listBots,
  listPendingInterrupts,
  publishBotChanges,
  queueBotWelcome,
  updateBot,
  writeBotSkill,
} from "@ownbot/db";
import { hasOwnerModelLock } from "@ownbot/runner/executor/provider-access.ts";
import { checkRemoteAgentEndpoint } from "@ownbot/adapters";
import { botPreview } from "./bot-preview.ts";
import { welcomePrompt } from "./bot-welcome.ts";
import { SkillError } from "./skills.ts";
import { AuthRequestError } from "../auth/errors.ts";

export class BotError extends Error {
  constructor(readonly code: "not_found" | "invalid_body" | "invalid_endpoint_url" | "bot_archived" | "bot_changed", readonly details: Record<string, unknown> = {}) {
    super(code);
    this.name = "BotError";
  }
}

export function botResponse(bot: Bot, accessLevel: "chat" | "manage" = "manage", member = false, workspaceOwned = true): BotRecord {
  return {
    accessLevel,
    workspaceOwned,
    memberPrivate: bot.memberPrivate,
    ...(member ? {} : { memberEdited: bot.memberEdited }),
    id: bot.id,
    name: bot.name,
    ...(bot.title ? { title: bot.title } : {}),
    description: bot.description,
    instructions: accessLevel === "chat" ? "" : bot.instructions,
    color: bot.color,
    // Stored value; null is resolved by the client (resolveAvatar).
    avatar: bot.avatar,
    modelId: bot.modelId,
    thinkingLevel: bot.thinkingLevel,
    reasoningDisplay: bot.reasoningDisplay,
    richUi: bot.richUi,
    remoteFilesInPages: bot.remoteFilesInPages,
    busyMessageMode: bot.busyMessageMode,
    ...(bot.voice ? { voice: bot.voice } : {}),
    runtime:
      bot.runtimeKind === "agui_remote"
        ? { kind: bot.runtimeKind, endpointUrl: member ? "" : bot.runtimeEndpointUrl!,
          // Which secret and header, never its value; only to those who may change the runtime.
          ...(!member && accessLevel === "manage" && bot.runtimeSecretId
            ? { secretId: bot.runtimeSecretId, secretHeader: bot.runtimeSecretHeader } : {}) }
        : { kind: bot.runtimeKind, provider: bot.provider },
    pinned: bot.pinned,
    position: bot.position,
    memoryLimit: bot.memoryLimit,
    memoryReviewInterval: bot.memoryReviewInterval,
    archivedAt: bot.archivedAt?.toISOString() ?? null,
    createdAt: bot.createdAt.toISOString(),
    updatedAt: bot.updatedAt.toISOString(),
  };
}

/**
 * The repository fields of a parsed body: `runtime` becomes runtime_kind and runtime_endpoint_url
 * (normalized); a BotError invalid_endpoint_url when the endpoint breaks the static rules
 * (adapters endpoint-url).
 */
function botFields(body: Partial<CreateBotBody>, privateOrigins: ReadonlySet<string>): Partial<BotFields> {
  const { runtime, welcome: _welcome, skillIds: _skillIds, ...fields } = body;
  if (runtime === undefined) return fields;
  if (runtime.kind === "cli") {
    return { ...fields, runtimeKind: "cli", runtimeEndpointUrl: null, runtimeSecretId: null, runtimeSecretHeader: null, provider: runtime.provider };
  }
  const verdict = checkRemoteAgentEndpoint(runtime.endpointUrl, privateOrigins);
  if (!verdict.ok) throw new BotError("invalid_endpoint_url", { reason: verdict.reason });
  // The runtime is replaced whole: a secret not named again is cleared (contracts RemoteBotRuntimeSchema).
  return { ...fields, runtimeKind: "agui_remote", runtimeEndpointUrl: verdict.url,
    runtimeSecretId: runtime.secretId ?? null, runtimeSecretHeader: runtime.secretHeader ?? null, provider: null };
}

/** A secret named for a remote runtime must be one of the bot owner's (the FK is the backstop). */
async function checkRuntimeSecret(db: Db | DbTransaction, ownerId: string, fields: Partial<BotFields>): Promise<void> {
  if (!fields.runtimeSecretId) return;
  if (!await getSecretRecord(db, { userId: ownerId, id: fields.runtimeSecretId })) {
    throw new BotError("invalid_body", { issues: [{ path: "runtime.secretId", message: "no such secret" }] });
  }
}

/**
 * A remote agent keeps its own thinking level: a level for a remote
 * bot is refused (400). A bot switched to remote has its stored level cleared.
 */
function withThinkingLevel(fields: Partial<BotFields>, current: Pick<Bot, "runtimeKind" | "thinkingLevel"> | null): Partial<BotFields> {
  const runtimeKind = fields.runtimeKind ?? current?.runtimeKind ?? "cli";
  if (runtimeKind !== "agui_remote") return fields;
  if (fields.thinkingLevel !== undefined && fields.thinkingLevel !== null) {
    throw new BotError("invalid_body", { issues: [{ path: "thinkingLevel", message: "a remote agent keeps its own thinking level" }] });
  }
  return current?.thinkingLevel ? { ...fields, thinkingLevel: null } : fields;
}

export type BotService = ReturnType<typeof createBotService>;

/**
 * Each bot's chats with open or recent runs, open first, then newest, and the fields older clients
 * read: the run that is active, else the newest one.
 */
async function botRunActivity(
  db: Db, userId: string, rows: readonly ThreadRunActivityRow[], waitingThreads: ReadonlySet<string>,
): Promise<Map<string, BotRunActivity>> {
  const open = (row: ThreadRunActivityRow) => row.active || row.queued || row.paused;
  const details = await listRunActivityDetails(db, userId, rows.filter(open));
  const sources = new Map(details.map((entry) => [entry.threadId, entry.source]));
  const chats = rows.map((row): ThreadRunActivity => {
    const source = sources.get(row.threadId);
    return {
      threadId: row.threadId,
      runId: row.runId,
      run: open(row) ? { queued: row.queued, retry: row.retry, hasParts: row.hasParts, handoff: row.handoff, ...(source ? { source } : {}) } : null,
      waiting: row.paused || waitingThreads.has(row.threadId),
      failure: row.failure,
      failedAt: row.failedAt?.toISOString() ?? null,
      completedAt: row.completedAt?.toISOString() ?? null,
    };
  });
  const byBot = new Map<string, BotRunActivity>();
  const newest = (a: ThreadRunActivityRow, b: ThreadRunActivityRow) => b.createdAt.getTime() - a.createdAt.getTime();
  const ordered = rows.map((row, index) => ({ row, chat: chats[index]! }))
    .sort((a, b) => Number(open(b.row)) - Number(open(a.row)) || newest(a.row, b.row));
  for (const { row, chat } of ordered) {
    const activity = byBot.get(row.botId) ?? { running: null, lastFailure: null, chats: [] };
    activity.chats.push(chat);
    byBot.set(row.botId, activity);
  }
  // Older clients read one run per bot: the active one, else the newest.
  const legacy = [...rows].sort((a, b) => Number(b.active) - Number(a.active) || newest(a, b));
  for (const row of legacy.reverse()) {
    const activity = byBot.get(row.botId)!;
    activity.running = row.legacyRunning;
    activity.lastFailure = row.failure;
  }
  return byBot;
}

export function createBotService({ db, remoteAgentPrivateOrigins: privateOrigins, semanticMemoryEnabled }: { db: Db; remoteAgentPrivateOrigins: ReadonlySet<string>; semanticMemoryEnabled?: boolean }) {
  async function get(userId: string, botId: string, member = false): Promise<BotRecord> {
    const manageable = member ? await getAccessibleBot(db, { botId, userId }, "manage") : undefined;
    if (manageable) return botResponse(manageable, "manage", true, manageable.userId === userId);
    const bot = await getAccessibleBot(db, { botId, userId });
    if (!bot) throw new BotError("not_found");
    return botResponse(bot, member ? "chat" : "manage", member, bot.userId === userId);
  }
  async function mutable(userId: string, botId: string): Promise<Bot> {
    const bot = await getAccessibleBot(db, { userId, botId });
    if (!bot) throw new BotError("not_found");
    if (!await getAccessibleBot(db, { userId, botId }, "manage")) throw new AuthRequestError("forbidden");
    if (bot.archivedAt) throw new BotError("bot_archived");
    return bot;
  }
  return {
    get, mutable,
    async list(userId: string, member = false) {
      const [rows, activity, runActivity, pending] = await Promise.all([
        listBots(db, { userId }),
        listBotActivity(db, { userId }),
        listThreadRunActivity(db, { userId }),
        listPendingInterrupts(db, { userId }),
      ]);
      const activityByBot = new Map(activity.map((entry) => [entry.botId, entry]));
      const runActivityByBot = await botRunActivity(db, userId, runActivity, new Set(pending.map(({ threadId }) => threadId)));
      // Includes questions and confirmation cards as well as permission approvals.
      const pendingByBot = new Map<string, number>();
      const nextExpiryByBot = new Map<string, Date>();
      for (const interrupt of pending) {
        pendingByBot.set(interrupt.botId, (pendingByBot.get(interrupt.botId) ?? 0) + 1);
        const next = nextExpiryByBot.get(interrupt.botId);
        if (!next || interrupt.expiresAt < next) nextExpiryByBot.set(interrupt.botId, interrupt.expiresAt);
      }
      return {
        bots: rows.map((bot) => {
          const latest = activityByBot.get(bot.id);
          return {
            ...botResponse(bot, bot.accessLevel, member, bot.userId === userId),
            lastActivityAt: latest?.lastMessageAt?.toISOString() ?? null,
            lastMessagePreview: botPreview(latest?.lastMessageText ?? null),
            pendingApprovals: pendingByBot.get(bot.id) ?? 0,
            pendingApprovalsExpireAt: nextExpiryByBot.get(bot.id)?.toISOString() ?? null,
            unreadChats: latest?.unreadChats ?? 0,
            activity: runActivityByBot.get(bot.id) ?? { running: null, lastFailure: null, chats: [] },
          };
        }),
      };
    },
    async create(userId: string, body: CreateBotBody, member = false) {
      return db.transaction(async (tx) => {
        if (member && body.runtime?.kind === "agui_remote") {
          throw new AuthRequestError("forbidden");
        }
        const fields = withThinkingLevel(botFields(body, privateOrigins), null);
        if (member && fields.modelId != null && fields.provider && await hasOwnerModelLock(tx, userId, fields.provider, true)) {
          delete fields.modelId;
        }
        await checkRuntimeSecret(tx, userId, fields);
        const bot = await createBot(tx, { userId, name: body.name, ...fields });
        const scope = { userId, botId: bot.id };
        for (const skillId of body.skillIds ?? []) {
          const result = await writeBotSkill(tx, { ...scope, skillId }, { enabled: true });
          if (result !== "saved") throw new SkillError(result);
        }
        if (body.welcome) await queueBotWelcome(tx, { ...scope, text: welcomePrompt(bot) });
        await publishBotChanges(tx, [bot.id]);
        return { bot: botResponse(bot, "manage", member) };
      });
    },
    async update(current: Bot, body: UpdateBotBody, actorId: string, memberActorId?: string) {
      const workspaceOwned = current.userId === actorId;
      if (memberActorId && body.runtime && (!workspaceOwned || body.runtime.kind !== "cli")) throw new AuthRequestError("forbidden");
      const fields = withThinkingLevel(botFields(body, privateOrigins), { runtimeKind: current.runtimeKind, thinkingLevel: current.thinkingLevel });
      const provider = fields.provider === undefined ? current.provider : fields.provider;
      if (memberActorId && fields.modelId !== undefined && provider && await hasOwnerModelLock(db, actorId, provider, current.memberPrivate)) {
        delete fields.modelId;
      }
      await checkRuntimeSecret(db, current.userId, fields);
      const updated = await updateBot(db, { botId: current.id, userId: current.userId, actorId, fields,
        ...(memberActorId && !workspaceOwned ? { memberActorId } : {}) });
      if (!updated && memberActorId) {
        await mutable(memberActorId, current.id);
        throw new BotError("not_found");
      }
      if (!updated) throw new BotError("bot_archived");
      return { bot: botResponse(updated, "manage", !!memberActorId, workspaceOwned) };
    },
    async archive(userId: string, botId: string, ownedOnly = false): Promise<void> {
      const bot = await getAccessibleBot(db, { userId, botId });
      if (!bot) throw new BotError("not_found");
      if (ownedOnly && bot.userId !== userId) throw new AuthRequestError("forbidden");
      if (!bot.archivedAt) await archiveBot(db, { botId: bot.id, userId: bot.userId, actorId: userId, semanticMemoryEnabled });
    },
    async liftRestriction(actorId: string, botId: string, updatedAt: string) {
      const bot = await liftBotRestriction(db, { actorId, botId, updatedAt });
      if (!bot) throw new BotError("not_found");
      if (bot === "bot_changed") throw new BotError(bot);
      return { bot: botResponse(bot, "manage", false, bot.userId === actorId) };
    },
  };
}
