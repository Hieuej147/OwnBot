import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  abandonGatewayAccountAttempt, disconnectGatewayAccount, finishGatewayAccountBlobCleanup,
  getGatewayProviderAccount, isGatewayAccountBlobPending, listGatewayAccountBlobCleanup,
  publishGatewayAccountBlob, stageGatewayAccountBlob, withGatewayAccountLease,
  type Db, type DbTransaction, type GatewayAccountAttempt, type GatewayAccountScope,
} from "@ownbot/db";
import { logEvent } from "@ownbot/runner/logging/logger.ts";

type Account = Pick<GatewayAccountScope, "userId" | "provider">;
type StoredAccount = NonNullable<Awaited<ReturnType<typeof getGatewayProviderAccount>>>;
type Refresh = (credential: Buffer) => Promise<Buffer>;
const KEY_VERSION = 1;
const IV_SIZE = 12;
const TAG_SIZE = 16;
const HEADER_SIZE = 1 + IV_SIZE + TAG_SIZE;
const MAX_CREDENTIAL_SIZE = 64 * 1024;
const CLEANUP_BATCH = 100;
const BLOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function decodeKey(value: string) {
  if (/^(?:[a-f\d]{2})+$/i.test(value)) return Buffer.from(value, "hex");
  if (!/^[A-Za-z\d+/_-]+={0,2}$/.test(value)) return;
  const decoded = Buffer.from(value, "base64");
  const canonical = value.replace(/=+$/, "").replace(/-/g, "+").replace(/_/g, "/");
  if (decoded.toString("base64").replace(/=+$/, "") === canonical) return decoded;
}

async function syncDirectory(path: string) {
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await directory.sync(); }
  finally { await directory.close(); }
}

function aad(scope: GatewayAccountScope, blobId: string, generation: number) {
  return Buffer.from(JSON.stringify([KEY_VERSION, scope.deployment, scope.userId, scope.provider, blobId, generation]));
}

function validCredential(value: Buffer) {
  return Buffer.isBuffer(value) && value.length > 0 && value.length <= MAX_CREDENTIAL_SIZE;
}

export function createAccountStore(db: Db, settings: { deployment: string; key: string }, source = process.env) {
  const directory = source.MODEL_GATEWAY_ACCOUNT_STORE_DIR;
  const encodedKey = source.MODEL_GATEWAY_ACCOUNT_STORE_KEY?.trim() ?? "";
  const secret = decodeKey(encodedKey);
  if (!directory || !secret || secret.length < 32 || encodedKey === settings.key.trim() ||
    secret.equals(Buffer.from(settings.key)) || decodeKey(settings.key.trim())?.equals(secret)) return;
  const key = Buffer.from(hkdfSync("sha256", secret, "", "ownbot.gateway-account-store.v1", 32));
  secret.fill(0);
  const root = resolve(directory);

  function scopeFor(account: Account): GatewayAccountScope {
    return { deployment: settings.deployment, userId: account.userId.toLowerCase(), provider: account.provider };
  }

  function location(id: string) {
    if (!BLOB_ID.test(id)) throw new Error("gateway_account_invalid_blob_id");
    const shard = join(root, id.slice(0, 2));
    const file = join(shard, id);
    return { shard, file, temp: file + ".tmp" };
  }

  async function writeBlob(scope: GatewayAccountScope, attempt: GatewayAccountAttempt, credential: Buffer) {
    const { shard, file, temp } = location(attempt.id);
    const iv = randomBytes(IV_SIZE);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad(scope, attempt.id, attempt.generation + 1));
    const ciphertext = Buffer.concat([cipher.update(credential), cipher.final()]);
    const created = await mkdir(shard, { recursive: true, mode: 0o700 });
    // A replica can observe a newly created shard before its creator has synced the root.
    await syncDirectory(root);
    if (created && created !== shard) {
      for (let parent = dirname(root); ; parent = dirname(parent)) {
        await syncDirectory(parent);
        if (parent === dirname(created)) break;
      }
    }
    await writeFile(temp, Buffer.concat([Buffer.from([KEY_VERSION]), iv, cipher.getAuthTag(), ciphertext]), {
      mode: 0o600, flag: "wx", flush: true,
    });
    await rename(temp, file);
    await syncDirectory(shard);
  }

  async function readBlob(scope: GatewayAccountScope, id: string, generation: number) {
    const { file } = location(id);
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
    if (!handle) return;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size <= HEADER_SIZE || stat.size > HEADER_SIZE + MAX_CREDENTIAL_SIZE) {
        throw new Error("gateway_account_invalid_blob");
      }
      const buffer = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== stat.size || buffer[0] !== KEY_VERSION) throw new Error("gateway_account_invalid_blob");
      const bytes = buffer.subarray(0, bytesRead);
      const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(1, 1 + IV_SIZE));
      decipher.setAAD(aad(scope, id, generation));
      decipher.setAuthTag(bytes.subarray(1 + IV_SIZE, HEADER_SIZE));
      return Buffer.concat([decipher.update(bytes.subarray(HEADER_SIZE)), decipher.final()]);
    } finally { await handle.close(); }
  }

  async function removeBlob(id: string) {
    const { shard, temp, file } = location(id);
    await rm(temp, { force: true });
    await rm(file, { force: true });
    await syncDirectory(shard).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  }

  async function recoverExpired(tx: DbTransaction, scope: GatewayAccountScope, account: StoredAccount | undefined) {
    if (!account?.attemptExpired || !account.attemptId || !account.attemptKind) return account;
    const attempt = { id: account.attemptId, generation: account.generation, kind: account.attemptKind };
    if (attempt.kind === "refresh" && await readBlob(scope, attempt.id, attempt.generation + 1)) {
      // A crash between rename and directory fsync can leave a complete file visible.
      await syncDirectory(location(attempt.id).shard);
      await publishGatewayAccountBlob(tx, scope, attempt);
    } else {
      await abandonGatewayAccountAttempt(tx, scope, attempt);
    }
    return getGatewayProviderAccount(tx, scope);
  }

  function finishWrite(scope: GatewayAccountScope, attempt: GatewayAccountAttempt, credential: Buffer) {
    return withGatewayAccountLease(db, scope, async (tx, allowed) => {
      if (!allowed) return;
      const account = await getGatewayProviderAccount(tx, scope);
      if (account?.attemptId !== attempt.id || account.attemptKind !== attempt.kind || account.generation !== attempt.generation) return;
      await writeBlob(scope, attempt, credential);
      return publishGatewayAccountBlob(tx, scope, attempt);
    });
  }

  async function guarded<T>(code: string, work: () => Promise<T>) {
    try { return await work(); }
    catch { throw new Error(code); }
  }

  return {
    metadata: (account: Account) => guarded("gateway_account_metadata_failed", () => {
      const scope = scopeFor(account);
      return withGatewayAccountLease(db, scope, async (tx, allowed) => {
        if (!allowed) return;
        const current = await recoverExpired(tx, scope, await getGatewayProviderAccount(tx, scope));
        return { generation: current?.generation ?? 0, status: current?.status ?? "needs_reconnect" as const };
      });
    }),
    read: (account: Account) => guarded("gateway_account_read_failed", () => {
      const scope = scopeFor(account);
      return withGatewayAccountLease(db, scope, async (tx, allowed) => {
        if (!allowed) return;
        const current = await recoverExpired(tx, scope, await getGatewayProviderAccount(tx, scope));
        if (current?.status !== "ready" || !current.blobId || current.attemptKind === "refresh") return;
        const credential = await readBlob(scope, current.blobId, current.generation);
        if (!credential) throw new Error("gateway_account_missing_blob");
        return { credential, generation: current.generation, revision: current.revision };
      });
    }),
    replace: (account: Account, expectedGeneration: number, credential: Buffer) => guarded("gateway_account_replace_failed", async () => {
      if (!validCredential(credential)) throw new Error("gateway_account_invalid_credential");
      const scope = scopeFor(account);
      const attempt = { id: randomUUID(), generation: expectedGeneration, kind: "replace" } as const;
      const staged = await withGatewayAccountLease(db, scope, async (tx, allowed) => {
        if (!allowed) return false;
        await recoverExpired(tx, scope, await getGatewayProviderAccount(tx, scope));
        return stageGatewayAccountBlob(tx, scope, attempt);
      });
      if (staged) return finishWrite(scope, attempt, credential);
    }),
    refresh: (account: Account, expectedGeneration: number, renew: Refresh) => guarded("gateway_account_refresh_failed", async () => {
      const scope = scopeFor(account);
      const attempt = { id: randomUUID(), generation: expectedGeneration, kind: "refresh" } as const;
      const credential = await withGatewayAccountLease(db, scope, async (tx, allowed) => {
        if (!allowed) return;
        const current = await recoverExpired(tx, scope, await getGatewayProviderAccount(tx, scope));
        if (current?.status !== "ready" || !current.blobId || current.attemptId || current.generation !== expectedGeneration) return;
        const value = await readBlob(scope, current.blobId, current.generation);
        if (!value) throw new Error("gateway_account_missing_blob");
        if (await stageGatewayAccountBlob(tx, scope, attempt)) return value;
      });
      if (!credential) return;
      let rotated: Buffer;
      try {
        rotated = await renew(credential);
        if (!validCredential(rotated)) throw new Error("gateway_account_invalid_credential");
      } catch {
        await withGatewayAccountLease(db, scope, async (tx, allowed) => {
          if (allowed) await abandonGatewayAccountAttempt(tx, scope, attempt);
        });
        throw new Error("gateway_account_provider_refresh_failed");
      }
      return finishWrite(scope, attempt, rotated);
    }),
    disconnect: (account: Account, expectedRevision?: number) => guarded("gateway_account_disconnect_failed", async () => {
      const scope = scopeFor(account);
      const disconnected = await withGatewayAccountLease(db, scope, async (tx, allowed) => {
        if (!allowed) return;
        const current = await getGatewayProviderAccount(tx, scope);
        if (expectedRevision !== undefined && current?.revision !== expectedRevision) return;
        const blobId = current?.blobId;
        return { revision: await disconnectGatewayAccount(tx, scope), blobId };
      });
      const blobId = disconnected?.blobId;
      if (blobId) {
        // Commit the revision before unlinking. The durable cleanup queue can retry a failed unlink.
        await withGatewayAccountLease(db, scope, async (tx) => {
          const blob = { ...scope, blobId };
          if (!await isGatewayAccountBlobPending(tx, blob)) return;
          await removeBlob(blobId);
          await finishGatewayAccountBlobCleanup(tx, blob);
        }).catch(() => logEvent({ event: "model_gateway.account_store_failed", code: "blob_cleanup_failed", userId: scope.userId, provider: scope.provider }));
      }
      return disconnected?.revision;
    }),
    cleanup: () => guarded("gateway_account_cleanup_failed", async () => {
      let after: string | undefined;
      for (;;) {
        const batch = await listGatewayAccountBlobCleanup(db, settings.deployment, after, CLEANUP_BATCH);
        for (const blob of batch) {
          after = blob.blobId;
          try {
            await withGatewayAccountLease(db, blob, async (tx, allowed) => {
              const account = await getGatewayProviderAccount(tx, blob);
              if (account?.attemptId === blob.blobId) {
                if (!account.attemptExpired || !allowed) return;
                await recoverExpired(tx, blob, account);
              }
              if (!await isGatewayAccountBlobPending(tx, blob)) return;
              await removeBlob(blob.blobId);
              await finishGatewayAccountBlobCleanup(tx, blob);
            });
          } catch {
            logEvent({ event: "model_gateway.account_store_failed", code: "blob_cleanup_failed", userId: blob.userId, provider: blob.provider });
          }
        }
        if (batch.length < CLEANUP_BATCH) return;
      }
    }),
  };
}
