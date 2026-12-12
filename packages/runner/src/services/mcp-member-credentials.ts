import { randomUUID } from "node:crypto";
import { mcpMemberCredentialCipher, SecretStoreError } from "@ownbot/adapters";
import { connectMcpCredential, getMcpCredentialCiphertext, type Db } from "@ownbot/db";

type Scope = { userId: string; serverId: string };

export function createMcpMemberCredentialStore(db: Db, encryptionKey: string | undefined) {
  const cipher = mcpMemberCredentialCipher(encryptionKey);
  return {
    async connect(scope: Scope, serverRevision: number, value: string): Promise<boolean> {
      const record = { ...scope, id: randomUUID() };
      const ciphertext = await cipher.seal(record, value);
      return connectMcpCredential(db, { ...record, ciphertext, serverRevision });
    },
    async load(record: Scope & { id: string }): Promise<string> {
      const ciphertext = await getMcpCredentialCiphertext(db, record);
      if (ciphertext === undefined) throw new SecretStoreError("not_found");
      return cipher.open({ ...record, ciphertext });
    },
  };
}

export type McpMemberCredentialStore = ReturnType<typeof createMcpMemberCredentialStore>;
