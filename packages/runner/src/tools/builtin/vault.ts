import { apiKeyCipher, type GuardedFetch } from "@ownbot/adapters";
import { ApiKeyReferenceSchema, apiKeyUrl, FORGET_SECRET_TOOL, LIST_SECRETS_TOOL, REQUEST_SECRET_TOOL, RequestSecretArgsSchema,
  SECRET_REQUEST_TOOL, SecretRequestArgsSchema, type ApiKeyAuth } from "@ownbot/contracts";
import { acquireApiKey, findApiKey, isApiKeyNameTaken, listBotApiKeys, ownsApiKeyBot, recordApiKeyUse, removeApiKey } from "@ownbot/db";
import { requestWithApiKey } from "../../services/vault-http.ts";
import { defineTool } from "../define-tool.ts";
import { ToolCallError, ToolRefusedError, type ToolContext } from "../types.ts";
import { QuestionPending } from "./ask-user.ts";

const authIdentity = (auth: ApiKeyAuth) => auth.type === "header" ? [auth.type, auth.name.toLowerCase()].join(":")
  : auth.type === "basic" ? [auth.type, auth.username].join(":") : auth.type;

const requestSecret = defineTool({
  surfaces: ["chat", "task", "routine", "group"],
  area: "secrets",
  name: REQUEST_SECRET_TOOL,
  description: "Ask for an API key in a protected card. Never ask for a key in chat text.",
  inputSchema: RequestSecretArgsSchema,
  intent: "read",
  describe: () => ({}),
  async execute({ replace, ...prompt }, permit, context) {
    context.redeem(permit);
    const { db, toolCallId } = context;
    const saved = await findApiKey(db, context, prompt.name);
    if (saved && (saved.origin !== prompt.origin || authIdentity(saved.auth) !== authIdentity(prompt.auth))) {
      throw new ToolRefusedError("This key name is already bound to a different origin or authentication scheme.");
    }
    if (saved && !replace) return { status: "saved", name: prompt.name };
    if (!context.canRequestSecret || !await ownsApiKeyBot(db, context)) {
      throw new ToolRefusedError("Ask the person to open the bot in OwnBot to enter an API key in a protected card.");
    }
    if (!saved && await isApiKeyNameTaken(db, context, prompt.name)) throw new ToolRefusedError("This key name is unavailable.");
    return new QuestionPending(toolCallId, {
      secretPrompt: { ...prompt, ...(saved ? { previous: { id: saved.id, revision: saved.revision } } : {}) },
    }, REQUEST_SECRET_TOOL);
  },
});

async function requireKey(context: ToolContext, name: string) {
  const key = await findApiKey(context.db, context, name);
  if (!key) throw new ToolRefusedError("This key is unavailable to the bot.");
  return key;
}

const keyTarget = (row: Awaited<ReturnType<typeof requireKey>>) => ({
  secretId: row.id, secretName: row.name, secretOrigin: row.origin, credentialRevision: String(row.revision),
});

function requiresPreparation(): never {
  throw new ToolRefusedError("The vault action needs a current key reference.");
}

export function createVaultTools(encryptionKey: string, fetch?: GuardedFetch) {
  const cipher = apiKeyCipher(encryptionKey);
  const secretRequest = defineTool({
    surfaces: ["chat", "task", "routine", "group"],
    area: "secrets",
    name: SECRET_REQUEST_TOOL,
    description: "Call an API with a saved key at its exact HTTPS origin.",
    inputSchema: SecretRequestArgsSchema,
    intent: "fetch",
    recordsEffect: true,
    describe: ({ name, url }) => {
      const target = apiKeyUrl(url)!;
      return { secretName: name, secretOrigin: target.origin, host: target.hostname };
    },
    async prepare(args, context) {
      const key = await requireKey(context, args.name);
      const url = apiKeyUrl(args.url)!;
      if (url.origin !== key.origin) throw new ToolRefusedError("The URL must match the key's saved HTTPS origin.");
      if (key.auth.type === "header" && new Headers(args.headers).has(key.auth.name)) {
        throw new ToolRefusedError("The request cannot set the key's authentication header.");
      }
      return {
        target: { ...keyTarget(key), host: url.hostname },
        async execute(permit, call) {
          call.redeem(permit);
          call.signal.throwIfAborted();
          const scope = { userId: call.userId, botId: call.botId, id: key.id, revision: key.revision };
          const row = await acquireApiKey(call.db, scope);
          if (!row) throw new ToolRefusedError("The key changed. Request approval again.");
          let value: string;
          try { value = await cipher.open(row); } catch { throw new ToolCallError("failed", "The API key could not be opened."); }
          let sent = false;
          const result = await requestWithApiKey(args, { ...key, value }, call.signal, fetch, () => { sent = true; });
          if (sent) await recordApiKeyUse(call.db, scope);
          if (result.error) throw new ToolCallError("failed", result.error);
          return result;
        },
      };
    },
    execute: requiresPreparation,
  });

  const forgetSecret = defineTool({
    surfaces: ["chat", "task", "routine", "group"],
    area: "secrets",
    name: FORGET_SECRET_TOOL,
    description: "Ask for approval to delete a saved API key.",
    inputSchema: ApiKeyReferenceSchema,
    intent: "write",
    describe: ({ name }) => ({ secretName: name }),
    async prepare({ name }, context) {
      const key = await requireKey(context, name);
      return {
        target: keyTarget(key),
        async execute(permit, call) {
          call.redeem(permit);
          call.signal.throwIfAborted();
          if (!await removeApiKey(call.db, key, call)) throw new ToolRefusedError("The key changed. Request approval again.");
          return { name, status: "deleted" };
        },
      };
    },
    execute: requiresPreparation,
  });

  const listSecrets = defineTool({
    surfaces: ["chat", "task", "routine", "group"],
    area: "secrets",
    name: LIST_SECRETS_TOOL,
    description: "List available API key references.",
    inputSchema: ApiKeyReferenceSchema.pick({}).strict(),
    intent: "read",
    describe: () => ({}),
    async execute(_args, permit, context) {
      context.redeem(permit);
      return (await listBotApiKeys(context.db, context)).map(({ name, origin, auth }) => ({ name, origin, authType: auth.type }));
    },
  });

  return [requestSecret, secretRequest, forgetSecret, listSecrets];
}
