import type { SecretStore } from "@ownbot/adapter-kit";
import { type Db, getRemoteBotSecret } from "@ownbot/db";
import { enteredCredential, type RemoteAgentCredential } from "../env.ts";
import type { RuntimeBot } from "./runtime-registry.ts";

/**
 * Reads a remote bot's saved secret when it dials. The secret goes only to the origin of the
 * endpoint stored with it: a run whose snapshot names another origin gets none (the host's
 * REMOTE_AGENT_CREDENTIALS entry, if any, applies instead).
 */
export function createRemoteCredentialLoader(db: Db, secrets: SecretStore) {
  return async (bot: RuntimeBot, origin: string): Promise<RemoteAgentCredential | undefined> => {
    const saved = await getRemoteBotSecret(db, bot.id);
    if (!saved || !URL.canParse(saved.endpointUrl) || new URL(saved.endpointUrl).origin !== origin) return undefined;
    return enteredCredential({ header: saved.header, value: await secrets.load({ userId: saved.userId, id: saved.secretId }) });
  };
}
