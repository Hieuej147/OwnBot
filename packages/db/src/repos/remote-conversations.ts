import { and, eq } from "drizzle-orm";
import { REMOTE_DELETE_MAX_ATTEMPTS } from "@ownbot/contracts";
import type { DbTransaction } from "../client.ts";
import { bots } from "../schema.ts";
import { stageBackgroundJob } from "./job-outbox.ts";

/**
 * Asks the remote agent of a chat the person deleted to drop what it stored for that conversation.
 * The job carries what the request needs, since the bot can change before it is sent.
 */
export async function stageRemoteConversationDeletion(
  tx: DbTransaction,
  scope: { userId: string; botId: string; threadId: string },
): Promise<void> {
  const [bot] = await tx.select({
    ownerId: bots.userId, endpointUrl: bots.runtimeEndpointUrl,
    secretId: bots.runtimeSecretId, header: bots.runtimeSecretHeader,
  }).from(bots).where(and(eq(bots.id, scope.botId), eq(bots.runtimeKind, "agui_remote")));
  if (!bot?.endpointUrl) return;
  // A query string can hold a key, and this request does not use it.
  const url = new URL(bot.endpointUrl);
  url.search = "";
  await stageBackgroundJob(tx, {
    job: { name: "remote.delete", payload: {
      userId: scope.userId, botId: scope.botId, threadId: scope.threadId, endpointUrl: url.href, attempt: 1,
      credential: bot.secretId && bot.header ? { userId: bot.ownerId, secretId: bot.secretId, header: bot.header } : null,
    } },
    availableAt: new Date(), maxAttempts: REMOTE_DELETE_MAX_ATTEMPTS,
  });
}
