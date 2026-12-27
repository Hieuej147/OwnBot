import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  abandonGatewayAccountAttempt, disconnectGatewayAccount, finishGatewayAccountBlobCleanup,
  getGatewayProviderAccount, isGatewayAccountBlobPending, listGatewayAccountBlobCleanup,
  publishGatewayAccountBlob, stageGatewayAccountBlob, withGatewayAccountLease,
  type Db, type DbTransaction, type GatewayAccountBlob, type GatewayAccountScope,
} from "@ownbot/db";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createAccountStore } from "./account-store.ts";
import { personalCredentials } from "./credentials.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, rename: vi.fn(fs.rename), rm: vi.fn(fs.rm) };
});
vi.mock("@ownbot/db", () => ({
  abandonGatewayAccountAttempt: vi.fn(),
  disconnectGatewayAccount: vi.fn(),
  finishGatewayAccountBlobCleanup: vi.fn(),
  getGatewayProviderAccount: vi.fn(),
  isGatewayAccountBlobPending: vi.fn(),
  listGatewayAccountBlobCleanup: vi.fn(),
  publishGatewayAccountBlob: vi.fn(),
  removeGatewaySignInFlow: vi.fn(),
  stageGatewayAccountBlob: vi.fn(),
  withGatewayAccountLease: vi.fn(),
}));

type Row = NonNullable<Awaited<ReturnType<typeof getGatewayProviderAccount>>>;
const db = {} as Db;
const tx = {} as DbTransaction;
const account = { userId: randomUUID(), provider: "codex" } as const;
const settings = { deployment: "test", key: "fixture-relay-key-for-testing-only" };
const credential = Buffer.from("fixture-gateway-access-and-refresh");
const rotated = Buffer.from("fixture-rotated-credential");
const key = Buffer.alloc(32, 33).toString("base64");
const rows = new Map<string, Row>();
const blobs = new Map<string, GatewayAccountBlob & { live: boolean }>();
let root: string;

function id(scope: GatewayAccountScope) {
  return JSON.stringify([scope.deployment, scope.userId, scope.provider]);
}

function store(encodedKey = key) {
  return createAccountStore(db, settings, {
    MODEL_GATEWAY_ACCOUNT_STORE_KEY: encodedKey, MODEL_GATEWAY_ACCOUNT_STORE_DIR: root,
  })!;
}

function current(user = account) {
  return rows.get(id({ ...user, deployment: settings.deployment }))!;
}

function pathFor(blobId: string) {
  return join(root, blobId.slice(0, 2), blobId);
}

function barrier<T>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => { release = resolve; });
  return { promise, release };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ownbot-account-store-"));
  vi.resetAllMocks();
  rows.clear();
  blobs.clear();
  vi.mocked(withGatewayAccountLease).mockImplementation((_db, _scope, work) => work(tx, true));
  vi.mocked(getGatewayProviderAccount).mockImplementation(async (_db, scope) => rows.get(id(scope)));
  vi.mocked(stageGatewayAccountBlob).mockImplementation(async (_tx, scope, attempt) => {
    const row = rows.get(id(scope)) ?? {
      ...scope, generation: 0, revision: 0, blobId: null, status: "connecting", createdAt: new Date(), updatedAt: new Date(),
    } as Row;
    if (row.generation !== attempt.generation || row.attemptId) return false;
    rows.set(id(scope), { ...row, attemptId: attempt.id, attemptKind: attempt.kind, attemptExpiresAt: new Date(), attemptExpired: false });
    blobs.set(attempt.id, { ...scope, blobId: attempt.id, live: false });
    return true;
  });
  vi.mocked(publishGatewayAccountBlob).mockImplementation(async (_tx, scope, attempt) => {
    const row = rows.get(id(scope));
    if (row?.attemptId !== attempt.id || row.generation !== attempt.generation) return;
    if (row.blobId) blobs.get(row.blobId)!.live = false;
    blobs.get(attempt.id)!.live = true;
    row.blobId = attempt.id;
    row.generation++;
    if (attempt.kind === "replace") row.revision++;
    row.status = "ready";
    row.attemptId = row.attemptKind = row.attemptExpiresAt = null;
    row.attemptExpired = false;
    return { generation: row.generation, revision: row.revision };
  });
  vi.mocked(abandonGatewayAccountAttempt).mockImplementation(async (_tx, scope, attempt) => {
    const row = rows.get(id(scope));
    if (row?.attemptId !== attempt.id || row.generation !== attempt.generation) return;
    row.attemptId = row.attemptKind = row.attemptExpiresAt = null;
    row.attemptExpired = false;
    if (attempt.kind === "refresh" || !row.blobId) row.status = "needs_reconnect";
  });
  vi.mocked(disconnectGatewayAccount).mockImplementation(async (_tx, scope) => {
    const row = rows.get(id(scope));
    if (!row?.blobId) return;
    blobs.get(row.blobId)!.live = false;
    row.blobId = null;
    row.status = "needs_reconnect";
    return { generation: ++row.generation, revision: ++row.revision };
  });
  vi.mocked(listGatewayAccountBlobCleanup).mockImplementation(async () =>
    Array.from(blobs.values()).filter((blob) => {
      const row = rows.get(id(blob));
      return !blob.live && (row?.attemptId !== blob.blobId || row.attemptExpired);
    }));
  vi.mocked(isGatewayAccountBlobPending).mockImplementation(async (_tx, blob) => blobs.get(blob.blobId)?.live === false);
  vi.mocked(finishGatewayAccountBlobCleanup).mockImplementation(async (_tx, blob) => { blobs.delete(blob.blobId); });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test("round trips encrypted credentials with a persistent revision", async () => {
  await expect(store().replace(account, 0, credential)).resolves.toEqual({ generation: 1, revision: 1 });
  await expect(store(Buffer.alloc(32, 33).toString("hex")).read(account))
    .resolves.toEqual({ credential, generation: 1, revision: 1 });
  const bytes = await readFile(pathFor(current().blobId!));
  expect(bytes[0]).toBe(1);
  expect(bytes.includes(credential)).toBe(false);
});

test("rejects the wrong key and authenticates the ciphertext against its account and blob ID", async () => {
  const gateway = store();
  const other = { ...account, userId: randomUUID() };
  await gateway.replace(account, 0, credential);
  await gateway.replace(other, 0, rotated);
  await expect(store(Buffer.alloc(32, 42).toString("hex")).read(account)).rejects.toThrow(/^gateway_account_read_failed$/);
  await copyFile(pathFor(current().blobId!), pathFor(current(other).blobId!));
  await expect(gateway.read(other)).rejects.toThrow(/^gateway_account_read_failed$/);
  await expect(gateway.read(account)).resolves.toMatchObject({ credential });
});

test.each(["before", "after"])("an interruption %s the durable write keeps the old version readable", async (point) => {
  const gateway = store();
  await gateway.replace(account, 0, credential);
  if (point === "before") vi.mocked(rename).mockRejectedValueOnce(new Error("fixture interrupted rename"));
  else vi.mocked(publishGatewayAccountBlob).mockRejectedValueOnce(new Error("fixture interrupted publish"));

  await expect(gateway.replace(account, 1, rotated)).rejects.toThrow(/^gateway_account_replace_failed$/);
  await expect(store().read(account)).resolves.toEqual({ credential, generation: 1, revision: 1 });
  current().attemptExpired = true;
  await store().cleanup();
  await expect(store().read(account)).resolves.toMatchObject({ credential });
  expect(blobs.size).toBe(1);
});

test("blocks a second refresh and recovers a durable rotation with the original revision", async () => {
  const gateway = store();
  await gateway.replace(account, 0, credential);
  const entered = barrier<Buffer>();
  const resume = barrier<Buffer>();
  const rotating = gateway.refresh(account, 1, (value) => {
    entered.release(value);
    return resume.promise;
  });
  const competing = vi.fn(async () => rotated);
  try {
    expect(await Promise.race([entered.promise, rotating])).toEqual(credential);
    await expect(store().refresh(account, 1, competing)).resolves.toBeUndefined();
    expect(competing).not.toHaveBeenCalled();
    vi.mocked(publishGatewayAccountBlob).mockRejectedValueOnce(new Error("fixture interrupted publish"));
  } finally {
    resume.release(rotated);
  }
  await expect(rotating).rejects.toThrow(/^gateway_account_refresh_failed$/);

  current().attemptExpired = true;
  await store().cleanup();
  await expect(store().read(account)).resolves.toEqual({ credential: rotated, generation: 2, revision: 1 });
});

test("an uncertain refresh without a durable result requires reconnect", async () => {
  const gateway = store();
  await gateway.replace(account, 0, credential);
  vi.mocked(rename).mockRejectedValueOnce(new Error("fixture interrupted rename"));
  await expect(gateway.refresh(account, 1, async () => rotated)).rejects.toThrow(/^gateway_account_refresh_failed$/);
  current().attemptExpired = true;
  await store().cleanup();
  expect(current().status).toBe("needs_reconnect");
  const renew = vi.fn(async () => rotated);
  await expect(store().refresh(account, 1, renew)).resolves.toBeUndefined();
  expect(renew).not.toHaveBeenCalled();
});

test("disconnect and cleanup safely repeat and remove both final and temporary files", async () => {
  const gateway = store();
  await gateway.replace(account, 0, credential);
  const file = pathFor(current().blobId!);
  await writeFile(file + ".tmp", Buffer.from("fixture ciphertext"));
  await expect(gateway.disconnect(account, 0)).resolves.toBeUndefined();
  await expect(gateway.read(account)).resolves.toMatchObject({ revision: 1 });
  await expect(gateway.disconnect(account)).resolves.toEqual({ generation: 2, revision: 2 });
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(gateway.disconnect(account)).resolves.toBeUndefined();
  await gateway.cleanup();
  await gateway.cleanup();
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(file + ".tmp")).rejects.toMatchObject({ code: "ENOENT" });
  await expect(gateway.read(account)).resolves.toBeUndefined();
});

test("a missing, short, or relay signing key leaves the store disabled", () => {
  expect(createAccountStore(db, settings, { MODEL_GATEWAY_ACCOUNT_STORE_DIR: root })).toBeUndefined();
  expect(store(Buffer.alloc(31, 33).toString("hex"))).toBeUndefined();
  expect(store(Buffer.from(settings.key).toString("base64"))).toBeUndefined();
});

test("cleanup logs only normalized codes and account identifiers", async () => {
  const gateway = store();
  await gateway.replace(account, 0, credential);
  const file = pathFor(current().blobId!);
  const log = captureLogs();
  try {
    vi.mocked(rm).mockRejectedValueOnce(new Error(`${file} ${credential.toString()} fixture-ciphertext`));
    await gateway.disconnect(account);
    expect(log.events).toEqual([{
      event: "model_gateway.account_store_failed", code: "blob_cleanup_failed", ...account,
    }]);
    expect(log.output()).not.toContain(file);
    expect(log.output()).not.toContain(credential.toString());
    expect(log.output()).not.toContain("fixture-ciphertext");
  } finally {
    log.restore();
  }
});


test("personal Codex requests share the G1 refresh and retain the account revision", async () => {
  const vault = store();
  const token = (expiresAt: number) => "fixture." + Buffer.from(JSON.stringify({ exp: expiresAt })).toString("base64url") + ".fixture";
  const oldAccess = token(Date.now() / 1000 + 60);
  const newAccess = token(Date.now() / 1000 + 3600);
  await vault.replace(account, 0, Buffer.from(JSON.stringify({
    tokens: { access_token: oldAccess, refresh_token: "fixture-old-refresh", account_id: "fixture-account" },
  })));
  const entered = barrier<void>();
  const resume = barrier<void>();
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    expect(url).toBe("https://auth.openai.com/oauth/token");
    expect(init?.redirect).toBe("error");
    expect(JSON.parse(String(init?.body))).toMatchObject({ grant_type: "refresh_token", refresh_token: "fixture-old-refresh" });
    expect(current().attemptKind).toBe("refresh");
    entered.release();
    await resume.promise;
    return Response.json({ access_token: newAccess, refresh_token: "fixture-new-refresh" });
  });
  const credentials = personalCredentials(vault, fetcher);
  const first = credentials.access(account, 1);
  let second: typeof first;
  try {
    await Promise.race([entered.promise, first.then(() => { throw new Error("Refresh did not start"); })]);
    second = credentials.access(account, 1);
  } finally {
    resume.release();
  }
  for (const result of await Promise.all([first, second])) {
    expect(result).toMatchObject({
      mode: "personal_gateway", access: newAccess, refresh: "fixture-new-refresh", accountId: "fixture-account",
    });
  }
  expect(fetcher).toHaveBeenCalledOnce();
  expect(await vault.read(account)).toMatchObject({ revision: 1, generation: 2 });
  expect(await credentials.access(account, 2)).toBeUndefined();
});
