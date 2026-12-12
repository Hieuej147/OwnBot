import type { SecretMetadata, SecretRecordStore, SecretStore } from "@ownbot/adapter-kit";
import type { CreateSecretBody, RotateSecretBody, Secret } from "@ownbot/contracts";
import {
  type Db,
  anySecretRecordExists,
  createSecretRecord,
  deleteSecretRecord,
  getSecretKeyCanary,
  getSecretRecord,
  insertSecretKeyCanary,
  listSecretRecords,
  rotateSecretRecord,
} from "@ownbot/db";

/** The port packages/adapters seals through, on the database's rows. */
export function createDbSecretRecords(db: Db): SecretRecordStore {
  return {
    create: (record) => createSecretRecord(db, record),
    get: (scope) => getSecretRecord(db, scope),
    rotate: (record) => rotateSecretRecord(db, record),
    remove: (scope) => deleteSecretRecord(db, scope),
    list: (scope) => listSecretRecords(db, scope),
    hasAny: () => anySecretRecordExists(db),
    canary: () => getSecretKeyCanary(db),
    addCanary: (ciphertext) => insertSecretKeyCanary(db, ciphertext),
  };
}

const secretResponse = (metadata: SecretMetadata): Secret => ({
  id: metadata.id,
  name: metadata.name,
  configured: true,
  createdAt: metadata.createdAt.toISOString(),
  updatedAt: metadata.updatedAt.toISOString(),
});

export type SecretService = ReturnType<typeof createSecretService>;

/** A user's secrets as the API shows them: metadata only; there is no way to read a value. */
export function createSecretService(store: SecretStore) {
  return {
    async list(userId: string): Promise<Secret[]> {
      return (await store.list({ userId })).map(secretResponse);
    },
    async create(userId: string, body: CreateSecretBody): Promise<Secret> {
      return secretResponse(await store.put(body.value, { userId, name: body.name }));
    },
    async rotate(userId: string, id: string, body: RotateSecretBody): Promise<Secret> {
      return secretResponse(await store.rotate({ userId, id, value: body.value }));
    },
    async remove(userId: string, id: string): Promise<void> {
      await store.delete({ userId, id });
    },
  };
}
