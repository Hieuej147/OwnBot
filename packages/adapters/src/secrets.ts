import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scrypt } from "node:crypto";
import type { ScryptOptions } from "node:crypto";
import type { ApiKeyAuth, SecretMetadata, SecretRecordStore, SecretStore } from "@ownbot/adapter-kit";

// As rakazo adapters/src/secrets.ts:21-30.
const VERSION_PREFIX = "v2:";
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const SCRYPT_OPTIONS: ScryptOptions = { N: 16_384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
/** Format of the additional data, so that a later format can never open what this one sealed. */
const AAD_FORMAT = 1;
const CANARY_TEXT = "ownbot-secrets-key-check";
const KEY_ENV = "OWNBOT_SECRETS_KEY";

export type SecretStoreErrorCode = "not_found" | "secret_limit" | "secret_name_taken" | "secret_in_use" | "secrets_unavailable";

/** A refusal of the store. Its message is its code: never a value, a key or an error from the cipher. */
export class SecretStoreError extends Error {
  constructor(readonly code: SecretStoreErrorCode) {
    super(code);
    this.name = "SecretStoreError";
  }
}

/** The configured key cannot serve the database: the server must not start. Never quotes the key. */
export class SecretKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretKeyError";
  }
}

/** In the threadpool, so sealing and reading leave the event loop free. */
function deriveKey(passphrase: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(passphrase, salt, KEY_BYTES, SCRYPT_OPTIONS, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

function lengthPrefixed(part: string): Buffer {
  const bytes = Buffer.from(part, "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

/**
 * Binds a value to its row. Unlike rakazo's record id alone, it holds the owner too, so a row moved to
 * another user does not open. Lengths are explicit, so no two (kind, parts) spell the same bytes.
 */
const additionalData = (kind: "secret" | "canary" | "website-login" | "mcp-member" | "voice" | "api-key", ...parts: string[]) =>
  Buffer.concat([Buffer.from([AAD_FORMAT]), ...[kind, ...parts].map(lengthPrefixed)]);
const secretData = (userId: string, id: string) => additionalData("secret", userId.toLowerCase(), id.toLowerCase());
const CANARY_DATA = additionalData("canary");

/** `v2:` + base64(salt, iv, tag, ciphertext), with a key derived per record (rakazo secrets.ts:94-102). */
async function seal(plaintext: string, passphrase: string, aad: Buffer): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", await deriveKey(passphrase, salt), iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return `${VERSION_PREFIX}${Buffer.concat([salt, iv, cipher.getAuthTag(), enc]).toString("base64")}`;
}

/** Null when anything does not authenticate; the cipher's own error goes nowhere. */
async function open(sealed: string, passphrase: string, aad: Buffer): Promise<string | null> {
  if (!sealed.startsWith(VERSION_PREFIX)) return null;
  const bytes = Buffer.from(sealed.slice(VERSION_PREFIX.length), "base64");
  if (bytes.length < SALT_BYTES + IV_BYTES + TAG_BYTES) return null;
  try {
    const key = await deriveKey(passphrase, bytes.subarray(0, SALT_BYTES));
    const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(SALT_BYTES, SALT_BYTES + IV_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAAD(aad);
    decipher.setAuthTag(bytes.subarray(SALT_BYTES + IV_BYTES, SALT_BYTES + IV_BYTES + TAG_BYTES));
    return Buffer.concat([decipher.update(bytes.subarray(SALT_BYTES + IV_BYTES + TAG_BYTES)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

export function mcpMemberCredentialCipher(encryptionKey: string | undefined) {
  const requireKey = () => {
    if (!encryptionKey) throw new SecretStoreError("secrets_unavailable");
    return encryptionKey;
  };
  const binding = ({ userId, serverId, id }: { userId: string; serverId: string; id: string }) =>
    additionalData("mcp-member", userId, serverId, id);
  return {
    seal: async (scope: Parameters<typeof binding>[0], value: string) => seal(value, requireKey(), binding(scope)),
    async open(scope: Parameters<typeof binding>[0] & { ciphertext: string }): Promise<string> {
      const value = await open(scope.ciphertext, requireKey(), binding(scope));
      if (value === null) throw new SecretStoreError("secrets_unavailable");
      return value;
    },
  };
}

export function voiceKeyCipher(encryptionKey: string | undefined) {
  const requireKey = () => {
    if (!encryptionKey) throw new SecretStoreError("secrets_unavailable");
    return encryptionKey;
  };
  return {
    seal: (endpoint: string, value: string) => seal(value, requireKey(), additionalData("voice", endpoint)),
    async open(endpoint: string, ciphertext: string): Promise<string> {
      const value = await open(ciphertext, requireKey(), additionalData("voice", endpoint));
      if (value === null) throw new SecretStoreError("secrets_unavailable");
      return value;
    },
  };
}

export function websiteLoginCipher(encryptionKey: string | undefined) {
  const requireKey = () => {
    if (!encryptionKey) throw new SecretStoreError("secrets_unavailable");
    return encryptionKey;
  };
  const binding = (record: { userId: string; botId: string; id: string; name: string; origin: string; fields: { label: string; hidden: boolean }[] }) =>
    additionalData("website-login", record.userId, record.botId, record.id, record.name, record.origin,
      JSON.stringify(record.fields.map(({ label, hidden }) => [label, hidden])));
  return {
    seal: (record: Parameters<typeof binding>[0], values: string[]) => seal(JSON.stringify(values), requireKey(), binding(record)),
    async open(record: Parameters<typeof binding>[0] & { ciphertext: string }): Promise<unknown> {
      const text = await open(record.ciphertext, requireKey(), binding(record));
      if (text === null) throw new SecretStoreError("secrets_unavailable");
      return JSON.parse(text);
    },
  };
}

export function apiKeyCipher(encryptionKey: string | undefined) {
  const requireKey = () => {
    if (!encryptionKey) throw new SecretStoreError("secrets_unavailable");
    return encryptionKey;
  };
  const binding = (row: { userId: string; botId: string; id: string; name: string; origin: string; auth: ApiKeyAuth }) =>
    additionalData("api-key", row.userId, row.botId, row.id, row.name, row.origin, row.auth.type,
      row.auth.type === "basic" ? row.auth.username : row.auth.type === "header" ? row.auth.name.toLowerCase() : "");
  return {
    seal: (row: Parameters<typeof binding>[0], value: string) => seal(value, requireKey(), binding(row)),
    async open(row: Parameters<typeof binding>[0] & { ciphertext: string }): Promise<string> {
      const value = await open(row.ciphertext, requireKey(), binding(row));
      if (value === null) throw new SecretStoreError("secrets_unavailable");
      return value;
    },
  };
}

/**
 * A SecretStore over sealed rows, after rakazo adapters/src/secrets.ts: one passphrase,
 * scrypt with a salt per record, AES-256-GCM. There is no way to change the passphrase, as in rakazo;
 * only a value can be rotated. With no passphrase every operation on a value refuses: a missing key
 * never counts as an empty credential.
 */
export function createSecretStore(options: { records: SecretRecordStore; encryptionKey: string | undefined }): SecretStore {
  const { records, encryptionKey } = options;
  const requireKey = (): string => {
    if (encryptionKey === undefined) throw new SecretStoreError("secrets_unavailable");
    return encryptionKey;
  };
  return {
    describe: () => ({
      id: "app-encrypted",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { rotate: true, ...(encryptionKey === undefined ? { degraded: true } : {}) },
    }),

    /**
     * Checks the key against the database, before any request (not in rakazo, where a wrong key only
     * shows at the first read): no key is allowed only while no secret is stored; a key must open the
     * check record, and the first key writes it. A key that does not open it stops the start, even with
     * no secret stored, so a mistyped key never passes for a new one.
     */
    async start() {
      const canary = await records.canary();
      if (encryptionKey === undefined) {
        if (await records.hasAny()) throw new SecretKeyError(`${KEY_ENV} is required: the database holds encrypted secrets`);
        return;
      }
      if (canary !== undefined) {
        if ((await open(canary, encryptionKey, CANARY_DATA)) !== CANARY_TEXT) throw new SecretKeyError(`${KEY_ENV} does not match this database`);
        return;
      }
      if (await records.hasAny()) throw new SecretKeyError("the database holds encrypted secrets but no key check record");
      // Several instances starting at once are not coordinated: one loses the insert and stops.
      if (!(await records.addCanary(await seal(CANARY_TEXT, encryptionKey, CANARY_DATA)))) {
        throw new SecretKeyError("the key check record was written during this start; start again");
      }
    },

    async put(value, { userId, name }): Promise<SecretMetadata> {
      const key = requireKey();
      // The id is chosen here: the seal is bound to it before any row exists.
      const id = randomUUID();
      const created = await records.create({ ciphertext: await seal(value, key, secretData(userId, id)), id, userId, name });
      if (created.status === "created") return created.secret;
      throw new SecretStoreError(created.status === "limit" ? "secret_limit" : "secret_name_taken");
    },

    async load({ userId, id }) {
      const key = requireKey();
      const record = await records.get({ userId, id });
      if (!record) throw new SecretStoreError("not_found");
      const value = await open(record.ciphertext, key, secretData(record.userId, record.id));
      if (value === null) throw new SecretStoreError("secrets_unavailable");
      return value;
    },

    async rotate({ userId, id, value }) {
      const key = requireKey();
      const rotated = await records.rotate({ ciphertext: await seal(value, key, secretData(userId, id)), id, userId });
      if (!rotated) throw new SecretStoreError("not_found");
      return rotated;
    },

    async delete(scope) {
      const removed = await records.remove(scope);
      if (removed === "deleted") return;
      throw new SecretStoreError(removed === "in_use" ? "secret_in_use" : "not_found");
    },

    list: (scope) => records.list(scope),

    // As rakazo secrets.ts:145-149: shapes of known credentials, whichever value they belong to.
    redact: (value) =>
      value
        .replace(/sk-[a-zA-Z0-9-_]{8,}/g, "[redacted]")
        .replace(/eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/g, "[redacted]"),
  };
}
