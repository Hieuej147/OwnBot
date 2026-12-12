import type { SecretStore } from "@ownbot/adapter-kit";
import type { RemoteAgentTestBody, RemoteAgentTestResult } from "@ownbot/contracts";
import { type Db, getRemoteBotSecret } from "@ownbot/db";
import type { RemoteAgentSettings } from "@ownbot/runner/env.ts";
import { testRemoteAgentConnection } from "@ownbot/runner/executor/remote-connection-test.ts";
import type { Resolver } from "@ownbot/adapters";
import type { BotService } from "./bots.ts";

/**
 * The bot form's Test button (OpenBot agents/connection-test.ts). A credential typed in the form is
 * sent once and never stored. With botId and none typed, the bot's saved secret is used, but only
 * for the origin it was saved with: testing another address never sends it there.
 */
export function createRemoteAgentTestService(deps: {
  db: Db; secrets: SecretStore; bots: BotService; settings: RemoteAgentSettings; resolve?: Resolver;
}) {
  return {
    async test(actorId: string, body: RemoteAgentTestBody): Promise<RemoteAgentTestResult> {
      let credential = body.credential;
      if (!credential && body.botId) {
        const bot = await deps.bots.mutable(actorId, body.botId);
        const saved = await getRemoteBotSecret(deps.db, bot.id);
        if (saved && URL.canParse(body.endpointUrl) && new URL(saved.endpointUrl).origin === new URL(body.endpointUrl).origin) {
          try {
            credential = { header: saved.header, value: await deps.secrets.load({ userId: saved.userId, id: saved.secretId }) };
          } catch {
            return { ok: false, reason: "secret_unavailable" };
          }
        }
      }
      return testRemoteAgentConnection({
        endpointUrl: body.endpointUrl, settings: deps.settings,
        ...(credential ? { credential } : {}), ...(deps.resolve ? { resolve: deps.resolve } : {}),
      });
    },
  };
}
