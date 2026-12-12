import { randomBytes } from "node:crypto";
import type { SecretMetadata, SecretRecordStore } from "@ownbot/adapter-kit";
import { describe, expect, test } from "vitest";
import { SecretKeyError, SecretStoreError, createSecretStore, mcpMemberCredentialCipher } from "./secrets.ts";

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const SENTINEL = "zz-plaintext-sentinel-9f3a";

type Row = { ciphertext: string; id: string; userId: string; name: string };

/** The record port in memory: the key rules need many databases, each with no neighbours. */
function memoryRecords() {
  const rows = new Map<string, Row>();
  const state: { canary?: string } = {};
  const metadata = (row: Row): SecretMetadata => ({ id: row.id, name: row.name, createdAt: new Date(0), updatedAt: new Date(0) });
  const records: SecretRecordStore = {
    create: async (record) => {
      rows.set(record.id, record);
      return { status: "created", secret: metadata(record) };
    },
    get: async ({ userId, id }) => {
      const row = rows.get(id);
      return row?.userId === userId ? row : undefined;
    },
    rotate: async ({ id, userId, ciphertext }) => {
      const row = rows.get(id);
      if (row?.userId !== userId) return undefined;
      row.ciphertext = ciphertext;
      return metadata(row);
    },
    remove: async ({ userId, id }) => (rows.get(id)?.userId === userId && rows.delete(id) ? "deleted" : "not_found"),
    list: async ({ userId }) => [...rows.values()].filter((row) => row.userId === userId).map(metadata),
    hasAny: async () => rows.size > 0,
    canary: async () => state.canary,
    addCanary: async (ciphertext) => {
      if (state.canary !== undefined) return false;
      state.canary = ciphertext;
      return true;
    },
  };
  return { records, rows, state };
}

const newKey = () => randomBytes(32).toString("base64");
const storeOn = (memory: ReturnType<typeof memoryRecords>, encryptionKey: string | undefined) => createSecretStore({ records: memory.records, encryptionKey });

const refusal = async (work: Promise<unknown>) => {
  const error = await work.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(SecretStoreError);
  return (error as SecretStoreError).code;
};

/** The sealed bytes with one region changed: salt 0-16, iv 16-28, tag 28-44, data 44-. */
const flipped = (sealed: string, at: number) => {
  const bytes = Buffer.from(sealed.slice(3), "base64");
  bytes[at]! ^= 1;
  return `v2:${bytes.toString("base64")}`;
};

test("MCP credential ciphertext is bound to the actor, server and credential generation", async () => {
  const cipher = mcpMemberCredentialCipher(newKey());
  const scope = { userId: USER_A, serverId: crypto.randomUUID(), id: crypto.randomUUID() };
  const ciphertext = await cipher.seal(scope, SENTINEL);
  expect(ciphertext).toMatch(/^v2:/);
  expect(ciphertext).not.toContain(SENTINEL);
  expect(await cipher.open({ ...scope, ciphertext })).toBe(SENTINEL);
  for (const changed of [{ userId: USER_B }, { serverId: crypto.randomUUID() }, { id: crypto.randomUUID() }]) {
    expect(await refusal(cipher.open({ ...scope, ...changed, ciphertext }))).toBe("secrets_unavailable");
  }
  expect(await refusal(mcpMemberCredentialCipher(undefined).seal(scope, SENTINEL))).toBe("secrets_unavailable");
});

describe("sealing", () => {
  test("a value comes back; what is stored holds neither it nor a reused salt or iv", async () => {
    const memory = memoryRecords();
    const store = storeOn(memory, newKey());
    const a = await store.put(SENTINEL, { userId: USER_A, name: "a" });
    const b = await store.put(SENTINEL, { userId: USER_A, name: "b" });
    expect(await store.load({ userId: USER_A, id: a.id })).toBe(SENTINEL);
    const [sealedA, sealedB] = [memory.rows.get(a.id)!.ciphertext, memory.rows.get(b.id)!.ciphertext];
    expect(sealedA.startsWith("v2:")).toBe(true);
    const [bytesA, bytesB] = [Buffer.from(sealedA.slice(3), "base64"), Buffer.from(sealedB.slice(3), "base64")];
    expect(bytesA).toHaveLength(16 + 12 + 16 + SENTINEL.length);
    expect(bytesA.toString("latin1")).not.toContain(SENTINEL);
    expect(bytesA.subarray(0, 16).equals(bytesB.subarray(0, 16))).toBe(false);
    expect(bytesA.subarray(16, 28).equals(bytesB.subarray(16, 28))).toBe(false);
  });

  test("a rotation seals anew", async () => {
    const memory = memoryRecords();
    const store = storeOn(memory, newKey());
    const secret = await store.put("old-value", { userId: USER_A, name: "a" });
    const before = memory.rows.get(secret.id)!.ciphertext;
    await store.rotate({ userId: USER_A, id: secret.id, value: "new-value" });
    expect(memory.rows.get(secret.id)!.ciphertext).not.toBe(before);
    expect(await store.load({ userId: USER_A, id: secret.id })).toBe("new-value");
  });

  test("another user's id reads, rotates and deletes like one that does not exist", async () => {
    const memory = memoryRecords();
    const store = storeOn(memory, newKey());
    const { id } = await store.put(SENTINEL, { userId: USER_A, name: "a" });
    expect(await refusal(store.load({ userId: USER_B, id }))).toBe("not_found");
    expect(await refusal(store.rotate({ userId: USER_B, id, value: "x" }))).toBe("not_found");
    expect(await refusal(store.delete({ userId: USER_B, id }))).toBe("not_found");
    expect(await refusal(store.load({ userId: USER_A, id: crypto.randomUUID() }))).toBe("not_found");
    expect(await store.load({ userId: USER_A, id })).toBe(SENTINEL);
  });

  test.each([
    ["salt", 0],
    ["iv", 16],
    ["tag", 28],
    ["data", 44],
  ])("a changed %s does not open, and says nothing of why", async (_name, at) => {
    const memory = memoryRecords();
    const store = storeOn(memory, newKey());
    const { id } = await store.put(SENTINEL, { userId: USER_A, name: "a" });
    const row = memory.rows.get(id)!;
    row.ciphertext = flipped(row.ciphertext, at);
    const error = await store.load({ userId: USER_A, id }).catch((caught: unknown) => caught as Error);
    expect(error).toMatchObject({ name: "SecretStoreError", message: "secrets_unavailable" });
    expect((error as Error).cause).toBeUndefined();
  });

  test.each([
    ["no version", "abc"],
    ["too short", "v2:YWJj"],
  ])("what is not a sealed value (%s) does not open", async (_name, ciphertext) => {
    const memory = memoryRecords();
    const store = storeOn(memory, newKey());
    const { id } = await store.put(SENTINEL, { userId: USER_A, name: "a" });
    memory.rows.get(id)!.ciphertext = ciphertext;
    expect(await refusal(store.load({ userId: USER_A, id }))).toBe("secrets_unavailable");
  });

  test("a sealed value moved to another row, or moved with its row to another user, does not open", async () => {
    const memory = memoryRecords();
    const store = storeOn(memory, newKey());
    const a = await store.put(SENTINEL, { userId: USER_A, name: "a" });
    const b = await store.put("other-value", { userId: USER_A, name: "b" });
    const c = await store.put("third-value", { userId: USER_B, name: "c" });
    const sealedOfA = memory.rows.get(a.id)!.ciphertext;
    memory.rows.get(b.id)!.ciphertext = sealedOfA;
    memory.rows.get(c.id)!.ciphertext = sealedOfA;
    expect(await refusal(store.load({ userId: USER_A, id: b.id }))).toBe("secrets_unavailable");
    expect(await refusal(store.load({ userId: USER_B, id: c.id }))).toBe("secrets_unavailable");
    memory.rows.get(a.id)!.userId = USER_B;
    expect(await refusal(store.load({ userId: USER_B, id: a.id }))).toBe("secrets_unavailable");
  });

  test("another passphrase does not open what one sealed", async () => {
    const memory = memoryRecords();
    const { id } = await storeOn(memory, newKey()).put(SENTINEL, { userId: USER_A, name: "a" });
    expect(await refusal(storeOn(memory, newKey()).load({ userId: USER_A, id }))).toBe("secrets_unavailable");
  });

  test("with no key every operation on a value refuses, and listing still answers", async () => {
    const memory = memoryRecords();
    const store = storeOn(memory, undefined);
    expect(await refusal(store.put("long-enough", { userId: USER_A, name: "a" }))).toBe("secrets_unavailable");
    expect(await refusal(store.rotate({ userId: USER_A, id: USER_B, value: "long-enough" }))).toBe("secrets_unavailable");
    expect(await refusal(store.load({ userId: USER_A, id: USER_B }))).toBe("secrets_unavailable");
    expect(memory.rows.size).toBe(0);
    expect(await store.list({ userId: USER_A })).toEqual([]);
  });
});

describe("the port's rakazo shape", () => {
  test("describe says what the store is, and that it is degraded with no key", () => {
    const memory = memoryRecords();
    expect(storeOn(memory, newKey()).describe()).toEqual({ id: "app-encrypted", contractVersion: "1", adapterVersion: "0.1.0", capabilities: { rotate: true } });
    expect(storeOn(memory, undefined).describe().capabilities).toEqual({ rotate: true, degraded: true });
  });

  test("redact hides the shapes of known credentials", () => {
    const store = storeOn(memoryRecords(), newKey());
    expect(store.redact("key sk-abcdefgh1234 and eyJhbGci.eyJzdWIi.c2lnbmF0dXJl end")).toBe("key [redacted] and [redacted] end");
    expect(store.redact("sk-short plain text")).toBe("sk-short plain text");
  });
});

describe("the key at startup", () => {
  test("no key and no secret: starts, and writes nothing", async () => {
    const memory = memoryRecords();
    await storeOn(memory, undefined).start();
    expect(memory.state.canary).toBeUndefined();
  });

  test("a first key writes the check record, which holds no key and no secret; the same key passes", async () => {
    const memory = memoryRecords();
    const key = newKey();
    await storeOn(memory, key).start();
    const canary = memory.state.canary!;
    expect(canary.startsWith("v2:")).toBe(true);
    expect(canary).not.toContain(key);
    await storeOn(memory, key).start();
    expect(memory.state.canary).toBe(canary);
  });

  test("a wrong key stops the start even with no secret stored: it must never pass for a new one", async () => {
    const memory = memoryRecords();
    await storeOn(memory, newKey()).start();
    const canary = memory.state.canary;
    await expect(storeOn(memory, newKey()).start()).rejects.toThrow("OWNBOT_SECRETS_KEY does not match this database");
    expect(memory.state.canary).toBe(canary);
  });

  test("a missing key with a check record but no secret starts: the store refuses every value", async () => {
    const memory = memoryRecords();
    await storeOn(memory, newKey()).start();
    await storeOn(memory, undefined).start();
  });

  test("a missing key stops the start once a secret is stored", async () => {
    const memory = memoryRecords();
    const store = storeOn(memory, newKey());
    await store.start();
    await store.put(SENTINEL, { userId: USER_A, name: "a" });
    await expect(storeOn(memory, undefined).start()).rejects.toThrow("OWNBOT_SECRETS_KEY is required");
  });

  test("secrets with no check record stop the start", async () => {
    const memory = memoryRecords();
    const store = storeOn(memory, newKey());
    await store.put(SENTINEL, { userId: USER_A, name: "a" });
    await expect(storeOn(memory, newKey()).start()).rejects.toThrow("no key check record");
  });

  test("an instance losing the race to write the record stops rather than guess", async () => {
    const memory = memoryRecords();
    const lost = { ...memory.records, addCanary: async () => false };
    await expect(createSecretStore({ records: lost, encryptionKey: newKey() }).start()).rejects.toThrow("start again");
  });

  test("no startup error quotes a key", async () => {
    const memory = memoryRecords();
    const [key, other] = [newKey(), newKey()];
    await storeOn(memory, key).start();
    const error = (await storeOn(memory, other).start().catch((caught: unknown) => caught)) as Error;
    expect(error).toBeInstanceOf(SecretKeyError);
    expect(error.message).not.toContain(other);
    expect(error.message).not.toContain(key);
  });
});
