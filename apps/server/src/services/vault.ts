import { randomUUID } from "node:crypto";
import { apiKeyCipher, SecretStoreError } from "@ownbot/adapters";
import { SecretRequestsResponseSchema, VaultResponseSchema, type AnswerSecretBody, type VaultApiKeyUpdate } from "@ownbot/contracts";
import { answerSecretRequest, deleteSecretRecord, getApiKey, getSecretRequest, listApiKeys, listSecretRequests, listVaultMetadata,
  removeApiKey, updateApiKey, type Db } from "@ownbot/db";

function dated<T extends { createdAt: Date | null; lastUsedAt: Date | null }>(row: T) {
  return { ...row, createdAt: row.createdAt?.toISOString() ?? null, lastUsedAt: row.lastUsedAt?.toISOString() ?? null };
}

export function createVaultService(db: Db, encryptionKey: string | undefined) {
  const cipher = apiKeyCipher(encryptionKey);
  const requireRequest = async (userId: string, id: string) => {
    const request = await getSecretRequest(db, userId, id);
    if (!request?.prompt) throw new SecretStoreError("not_found");
    return { ...request, prompt: request.prompt };
  };
  const requireKey = async (userId: string, id: string) => {
    const key = await getApiKey(db, { userId, id });
    if (!key) throw new SecretStoreError("not_found");
    return key;
  };

  return {
    requireRequest,
    requireKey,
    async list(userId: string) {
      const [rows, metadata] = await Promise.all([listApiKeys(db, { userId }), listVaultMetadata(db, userId)]);
      return VaultResponseSchema.parse({
        enabled: Boolean(encryptionKey),
        ...metadata,
        keys: rows.map((row) => {
          const { id, name, label, origin, botIds, createdAt, lastUsedAt } = dated(row);
          return { id, name, label, origin, botIds, createdAt, lastUsedAt, authType: row.auth.type };
        }),
        logins: metadata.logins.map((row) => ({ ...dated(row), updatedAt: row.updatedAt.toISOString() })),
        personalMcp: metadata.personalMcp.map(dated),
        configuredMcp: metadata.configuredMcp.map((row) => ({ ...dated(row), updatedAt: row.updatedAt.toISOString() })),
      });
    },
    async update(userId: string, id: string, { value, botIds }: VaultApiKeyUpdate) {
      const row = await requireKey(userId, id);
      const ciphertext = value === undefined ? undefined : await cipher.seal(row, value);
      if (!await updateApiKey(db, row, { ciphertext, botIds })) throw new SecretStoreError("not_found");
    },
    async remove(userId: string, id: string) {
      if (!await removeApiKey(db, await requireKey(userId, id))) throw new SecretStoreError("not_found");
    },
    async removeMcp(userId: string, id: string, serverIds: string[]) {
      const result = await deleteSecretRecord(db, { userId, id, disableMcpServers: serverIds });
      if (result !== "deleted") throw new SecretStoreError(result === "in_use" ? "secret_in_use" : "not_found");
    },
    async requests(userId: string) {
      const requests = encryptionKey ? await listSecretRequests(db, userId) : [];
      return SecretRequestsResponseSchema.parse({ requests: requests.flatMap(({ id, threadId, botId, botName, prompt }) => {
        if (!prompt) return [];
        const { name, label, origin, auth, previous } = prompt;
        return [{ id, threadId, botId, botName, name, label, origin, auth, replacing: Boolean(previous) }];
      }) });
    },
    async answer(userId: string, interruptId: string, body: AnswerSecretBody) {
      const { botId, threadId, prompt } = await requireRequest(userId, interruptId);
      let row: Parameters<typeof answerSecretRequest>[2];
      if ("value" in body) {
        const { name, origin, auth, label, previous } = prompt;
        const prior = previous && await getApiKey(db, { userId, id: previous.id });
        if (previous && (!prior || prior.revision !== previous.revision)) throw new SecretStoreError("not_found");
        const binding = { userId, botId: prior ? prior.botId : botId, id: prior ? prior.id : randomUUID(), name, origin, auth, label };
        row = { ...binding, ciphertext: await cipher.seal(binding, body.value) };
      }
      if (!await answerSecretRequest(db, { userId, interruptId, threadId }, row)) throw new SecretStoreError("not_found");
    },
  };
}

export type VaultService = ReturnType<typeof createVaultService>;
