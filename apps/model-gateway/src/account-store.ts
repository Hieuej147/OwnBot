import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, generateKeyPair, hkdfSync, randomBytes, randomUUID, webcrypto } from "node:crypto";
import { constants } from "node:fs";
import { link, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { PersonalGatewayProvider } from "@ownbot/contracts";
import {
  abandonGatewayAccountAttempt, allowGatewaySignInStart, checkGatewaySignInFence, cleanupGatewaySignInFlows,
  completeGatewaySignInFlow, disconnectGatewayAccount, finishGatewayAccountBlobCleanup, gatewaySignInTime,
  getGatewayProviderAccount, isGatewayAccountBlobPending, listGatewayAccountBlobCleanup,
  publishGatewayAccountBlob, readGatewaySignInFlow, removeGatewaySignInFlow, saveGatewaySignInFlow,
  stageGatewayAccountBlob, withGatewayAccountLease, withGatewaySignInKeyLock,
  type Db, type DbTransaction, type GatewayAccountAttempt, type GatewayAccountScope,
  type GatewaySignInFence, type GatewaySignInFlowData,
} from "@ownbot/db";
import { logEvent } from "@ownbot/runner/logging/logger.ts";

type Account = Pick<GatewayAccountScope, "userId" | "provider">;
type SignInAccount = { userId: string; provider: PersonalGatewayProvider };
type SignInKey = { id: string; publicKey: string; privateKey: webcrypto.CryptoKey };
type StoredAccount = NonNullable<Awaited<ReturnType<typeof getGatewayProviderAccount>>>;
type Refresh = (credential: Buffer) => Promise<Buffer>;
const KEY_VERSION = 1;
const IV_SIZE = 12;
const TAG_SIZE = 16;
const HEADER_SIZE = 1 + IV_SIZE + TAG_SIZE;
const MAX_CREDENTIAL_SIZE = 64 * 1024;
const CLEANUP_BATCH = 100;
const PROVIDER_REFRESH_FAILED = "gateway_account_provider_refresh_failed";
const BLOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const generateKeyPairAsync = promisify(generateKeyPair);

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

  function seal(plaintext: Buffer, context: Buffer) {
    const iv = randomBytes(IV_SIZE);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(context);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return Buffer.concat([Buffer.from([KEY_VERSION]), iv, cipher.getAuthTag(), ciphertext]);
  }

  function unseal(bytes: Buffer, context: Buffer) {
    if (bytes.length <= HEADER_SIZE || bytes[0] !== KEY_VERSION) throw new Error("gateway_account_invalid_blob");
    const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(1, 1 + IV_SIZE));
    decipher.setAAD(context);
    decipher.setAuthTag(bytes.subarray(1 + IV_SIZE, HEADER_SIZE));
    const plaintext = decipher.update(bytes.subarray(HEADER_SIZE));
    try { decipher.final(); return plaintext; }
    catch (error) { plaintext.fill(0); throw error; }
  }

  async function writeBlob(scope: GatewayAccountScope, attempt: GatewayAccountAttempt, credential: Buffer) {
    const { shard, file, temp } = location(attempt.id);
    const created = await mkdir(shard, { recursive: true, mode: 0o700 });
    // A replica can observe a newly created shard before its creator has synced the root.
    await syncDirectory(root);
    if (created && created !== shard) {
      for (let parent = dirname(root); ; parent = dirname(parent)) {
        await syncDirectory(parent);
        if (parent === dirname(created)) break;
      }
    }
    await writeFile(temp, seal(credential, aad(scope, attempt.id, attempt.generation + 1)), {
      mode: 0o600, flag: "wx", flush: true,
    });
    await rename(temp, file);
    await syncDirectory(shard);
  }

  async function readBlob(scope: GatewayAccountScope, id: string, generation: number) {
    const { file } = location(id);
    return readSealed(file, aad(scope, id, generation));
  }

  async function readSealed(file: string, context: Buffer) {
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
      if (bytesRead !== stat.size) throw new Error("gateway_account_invalid_blob");
      return unseal(buffer.subarray(0, bytesRead), context);
    } finally { await handle.close(); }
  }

  const keyContext = Buffer.from(JSON.stringify(["claude-sign-in-key", settings.deployment]));
  const keyFile = join(root, "claude-sign-in-key");
  let signInKey: Promise<SignInKey> | undefined;

  async function loadSignInKey() {
    return withGatewaySignInKeyLock(db, settings.deployment, async () => {
      let plaintext = await readSealed(keyFile, keyContext);
      if (!plaintext) {
        const { privateKey } = await generateKeyPairAsync("rsa", { modulusLength: 2048 });
        const der = privateKey.export({ format: "der", type: "pkcs8" });
        const temp = keyFile + "." + randomUUID() + ".tmp";
        const candidate = Buffer.concat([Buffer.from(randomUUID()), der]);
        der.fill(0);
        try {
          await mkdir(root, { recursive: true, mode: 0o700 });
          await writeFile(temp, seal(candidate, keyContext), { mode: 0o600, flag: "wx", flush: true });
          // A writer that lost its DB connection cannot overwrite the published key.
          await link(temp, keyFile).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
        } finally {
          candidate.fill(0);
          await rm(temp, { force: true });
        }
        plaintext = await readSealed(keyFile, keyContext);
      }
      if (!plaintext) throw new Error("gateway_sign_in_key_missing");
      try {
        await syncDirectory(root);
        const id = plaintext.toString("ascii", 0, 36);
        if (!BLOB_ID.test(id)) throw new Error("gateway_sign_in_key_invalid");
        const der = plaintext.subarray(36);
        const publicKey = createPublicKey(createPrivateKey({ key: der, format: "der", type: "pkcs8" }))
          .export({ format: "der", type: "spki" }).toString("base64");
        const privateKey = await webcrypto.subtle.importKey("pkcs8", der,
          { name: "RSA-OAEP", hash: "SHA-256" }, false, ["unwrapKey"]);
        return { id, publicKey, privateKey };
      } finally { plaintext.fill(0); }
    });
  }

  function signInContext(account: SignInAccount, flowId: string) {
    return Buffer.from(JSON.stringify(["device-sign-in", settings.deployment, account.userId.toLowerCase(), account.provider, flowId]));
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

  function finishWrite(scope: GatewayAccountScope, attempt: GatewayAccountAttempt, credential: Buffer, fence?: GatewaySignInFence) {
    return withGatewayAccountLease(db, scope, async (tx, allowed) => {
      if (!allowed) return;
      const account = await getGatewayProviderAccount(tx, scope);
      if (account?.attemptId !== attempt.id || account.attemptKind !== attempt.kind || account.generation !== attempt.generation) return;
      if (fence && !await checkGatewaySignInFence(tx, scope, fence)) {
        await abandonGatewayAccountAttempt(tx, scope, attempt);
        return;
      }
      await writeBlob(scope, attempt, credential);
      const published = await publishGatewayAccountBlob(tx, scope, attempt);
      if (published && fence) await completeGatewaySignInFlow(tx, scope, fence);
      return published;
    });
  }

  async function guarded<T>(code: string, work: () => Promise<T>) {
    try { return await work(); }
    catch (error) {
      // The provider's refusal is a normalized code callers act on; every other failure is hidden.
      if (error instanceof Error && error.message === PROVIDER_REFRESH_FAILED) throw error;
      throw new Error(code);
    }
  }

  function readAccount(account: Account, reconnect: boolean) {
    return guarded("gateway_account_read_failed", () => {
      const scope = scopeFor(account);
      return withGatewayAccountLease(db, scope, async (tx, allowed) => {
        if (!allowed) return;
        const current = await recoverExpired(tx, scope, await getGatewayProviderAccount(tx, scope));
        if (!current?.blobId || (!reconnect && (current.status !== "ready" || current.attemptKind === "refresh"))) return;
        const credential = await readBlob(scope, current.blobId, current.generation);
        if (!credential) throw new Error("gateway_account_missing_blob");
        return { credential, generation: current.generation, revision: current.revision };
      });
    });
  }

  return {
    signInKey: () => signInKey ??= guarded("gateway_sign_in_key_failed", loadSignInKey)
      .catch((error: unknown) => { signInKey = undefined; throw error; }),
    sealDevice: (account: SignInAccount, id: string, secret: Buffer) => seal(secret, signInContext(account, id)).toString("base64"),
    openDevice: (account: SignInAccount, id: string, secret: string) => unseal(Buffer.from(secret, "base64"), signInContext(account, id)),
    withSignInFlow: <T>(account: SignInAccount, work: (state: {
      now: number;
      current: GatewaySignInFlowData | undefined;
      metadata: { generation: number; status: string; stored: boolean };
      save(flow: GatewaySignInFlowData): Promise<void>;
      remove(): Promise<void>;
      allowStart(): Promise<boolean>;
    }) => Promise<T>) => guarded("gateway_sign_in_state_failed", () => {
      const scope = { ...scopeFor(account), provider: account.provider };
      return withGatewayAccountLease(db, scope, async (tx, allowed) => {
        if (!allowed) return;
        const now = await gatewaySignInTime(tx);
        const current = await readGatewaySignInFlow(tx, scope);
        const stored = await recoverExpired(tx, scope, await getGatewayProviderAccount(tx, scope));
        return work({
          now, current: current && current.expiresAt > now ? current : undefined,
          metadata: { generation: stored?.generation ?? 0, status: stored?.status ?? "needs_reconnect", stored: Boolean(stored?.blobId) },
          save: (flow) => saveGatewaySignInFlow(tx, scope, flow),
          remove: () => removeGatewaySignInFlow(tx, scope),
          allowStart: () => allowGatewaySignInStart(tx, scope.deployment),
        });
      });
    }),
    cleanupSignInFlows: () => guarded("gateway_sign_in_cleanup_failed", () => cleanupGatewaySignInFlows(db, settings.deployment)),
    metadata: (account: Account) => guarded("gateway_account_metadata_failed", () => {
      const scope = scopeFor(account);
      return withGatewayAccountLease(db, scope, async (tx, allowed) => {
        if (!allowed) return;
        const current = await recoverExpired(tx, scope, await getGatewayProviderAccount(tx, scope));
        return { generation: current?.generation ?? 0, status: current?.status ?? "needs_reconnect" as const };
      });
    }),
    read: (account: Account) => readAccount(account, false),
    readForReconnect: (account: SignInAccount) => readAccount(account, true),
    replace: (account: Account, expectedGeneration: number, credential: Buffer, fence?: GatewaySignInFence) => guarded("gateway_account_replace_failed", async () => {
      if (!validCredential(credential)) throw new Error("gateway_account_invalid_credential");
      const scope = scopeFor(account);
      const attempt = { id: randomUUID(), generation: expectedGeneration, kind: "replace" } as const;
      const staged = await withGatewayAccountLease(db, scope, async (tx, allowed) => {
        if (!allowed || (fence && !await checkGatewaySignInFence(tx, scope, fence))) return false;
        await recoverExpired(tx, scope, await getGatewayProviderAccount(tx, scope));
        return stageGatewayAccountBlob(tx, scope, attempt);
      });
      if (staged) return finishWrite(scope, attempt, credential, fence);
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
        throw new Error(PROVIDER_REFRESH_FAILED);
      }
      return finishWrite(scope, attempt, rotated);
    }),
    disconnect: (account: Account, expectedRevision?: number) => guarded("gateway_account_disconnect_failed", async () => {
      const scope = scopeFor(account);
      const disconnected = await withGatewayAccountLease(db, scope, async (tx, allowed) => {
        if (!allowed) return;
        const current = await getGatewayProviderAccount(tx, scope);
        if (expectedRevision !== undefined && current?.revision !== expectedRevision) return;
        if (expectedRevision === undefined) await removeGatewaySignInFlow(tx, scope);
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
