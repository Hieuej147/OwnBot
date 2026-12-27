import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ArtifactTooLargeError } from "@ownbot/adapter-kit";
import { LocalArtifactStore, openArtifactStore, readArtifactSettings } from "./local-artifact-store.ts";

let directory: string;
const userId = randomUUID();
async function* chunks() { yield Uint8Array.of(0, 255); yield Uint8Array.of(5); }

beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "ownbot-artifact-")); });
afterEach(() => rm(directory, { recursive: true, force: true }));

test("stores bytes, their hash and head privately; remove and removeUser are idempotent", async () => {
  const store = await LocalArtifactStore.open(directory, 0);
  const stored = await store.put({ userId, bytes: chunks(), maxBytes: 3 });
  const expected = Uint8Array.of(0, 255, 5);
  expect(stored).toMatchObject({ sizeBytes: 3, head: expected, sha256: createHash("sha256").update(expected).digest("hex") });
  expect((await lstat(join(directory, userId))).mode & 0o777).toBe(0o700);
  expect((await lstat(join(directory, userId, stored.storageKey))).mode & 0o777).toBe(0o600);
  const blob = await store.get({ userId, storageKey: stored.storageKey });
  expect(new Uint8Array(await new Response(blob!.stream).arrayBuffer())).toEqual(expected);
  expect(await store.get({ userId: randomUUID(), storageKey: stored.storageKey })).toBeNull();
  await store.remove({ userId, storageKey: stored.storageKey });
  await store.remove({ userId, storageKey: stored.storageKey });
  expect(await store.get({ userId, storageKey: stored.storageKey })).toBeNull();
  await store.removeUser(userId);
  await store.removeUser(userId);
  expect(await readdir(directory)).toEqual([]);
});

test("rejects traversal and symlinks and removes the temporary file at the byte limit", async () => {
  const store = await LocalArtifactStore.open(directory, 0);
  await expect(store.put({ userId, bytes: chunks(), maxBytes: 2 })).rejects.toBeInstanceOf(ArtifactTooLargeError);
  expect(await readdir(join(directory, userId))).toEqual([]);
  await expect(store.put({ userId: "../user", bytes: chunks(), maxBytes: 3 })).rejects.toThrow("identifier");
  await expect(store.get({ userId, storageKey: "../secret" })).rejects.toThrow("identifier");
  await expect(store.remove({ userId, storageKey: "../secret" })).rejects.toThrow("identifier");
  await expect(store.removeUser("..")).rejects.toThrow("identifier");
  const storageKey = randomUUID();
  await symlink(directory, join(directory, userId, storageKey));
  await expect(store.get({ userId, storageKey })).rejects.toMatchObject({ code: "ELOOP" });
  await expect(openArtifactStore({ artifactsDir: join(directory, userId, storageKey) })).resolves.toBeUndefined();
});

test("both processes derive the same default directory and the environment accepts optional caps and a reserve", () => {
  expect(readArtifactSettings({})).toMatchObject({ artifactsDir: expect.stringMatching(/\/data\/artifacts$/), artifactMaxBytes: Number.MAX_SAFE_INTEGER, memberFileMaxBytes: 26_214_400 });
  expect(readArtifactSettings({ ARTIFACTS_DIR: directory, ARTIFACT_MAX_BYTES: "1024" })).toMatchObject({ artifactsDir: directory, artifactMaxBytes: 1024 });
  expect(readArtifactSettings({ ARTIFACT_MAX_BYTES: "26214401", MEMBER_FILE_MAX_BYTES: "0", FILE_FREE_SPACE_RESERVE_BYTES: "0" }))
    .toMatchObject({ artifactMaxBytes: 26_214_401, memberFileMaxBytes: Number.MAX_SAFE_INTEGER, fileFreeSpaceReserveBytes: 0 });
  expect(() => readArtifactSettings({ ARTIFACT_MAX_BYTES: "-1" })).toThrow("ARTIFACT_MAX_BYTES");
});

test("known-size transfers compete for the reserve and abort releases the reservation", async () => {
  const store = await LocalArtifactStore.open(directory, 4, async () => 10);
  const controller = new AbortController();
  let start!: () => void;
  let resume!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  const barrier = new Promise<void>((resolve) => { resume = resolve; });
  const bytes = async function* () {
    yield Uint8Array.of(1);
    start();
    await barrier;
    yield Uint8Array.of(2, 3, 4, 5, 6);
  };
  const pending = store.put({ userId, bytes: bytes(), maxBytes: 6, expectedBytes: 6, signal: controller.signal });
  await started;
  try {
    await expect(store.put({ userId, bytes: chunks(), maxBytes: 3, expectedBytes: 3 }))
      .rejects.toThrow("free-space reserve");
  } finally {
    controller.abort();
    resume();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  }
  expect(await readdir(join(directory, userId))).toEqual([]);
  await expect(store.put({ userId, bytes: chunks(), maxBytes: 3, expectedBytes: 3 })).resolves.toMatchObject({ sizeBytes: 3 });
});


test("local is the default and malformed backend selection fails closed", () => {
  expect(readArtifactSettings({ ARTIFACT_STORE: "local" })).toEqual(readArtifactSettings({}));
  expect(() => readArtifactSettings({ ARTIFACT_STORE: "unknown" })).toThrow("ARTIFACT_STORE must be local or s3");
  expect(() => readArtifactSettings({ ARTIFACT_STORE: "s3" })).toThrow("S3_ENDPOINT");
});
