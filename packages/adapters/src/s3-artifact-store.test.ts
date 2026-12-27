import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand,
  DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand, ListMultipartUploadsCommand, ListObjectsV2Command, NoSuchKey,
  PutObjectCommand, S3Client, UploadPartCommand,
} from "@aws-sdk/client-s3";
import { expect, test, vi } from "vitest";
import { ArtifactTooLargeError } from "@ownbot/adapter-kit";
import { openArtifactStore, readArtifactSettings } from "./local-artifact-store.ts";
import { S3ArtifactStore } from "./s3-artifact-store.ts";

const environment = {
  ARTIFACT_STORE: "s3", S3_ENDPOINT: "http://127.0.0.1:3900", S3_BUCKET: "artifacts-test",
  S3_REGION: "garage", S3_ACCESS_KEY_ID: "test-key", S3_SECRET_ACCESS_KEY: "test-secret", S3_PATH_STYLE: "true",
};
const userId = randomUUID();
const otherUser = randomUUID();
const partBytes = 16 * 1024 * 1024;

async function* bytes(...chunks: Uint8Array[]) { yield* chunks; }

function fakeS3() {
  const settings = readArtifactSettings(environment);
  if (settings.store !== "s3") throw new Error("Expected S3 settings");
  const client = new S3Client({ region: "garage" });
  const objects = new Map<string, Buffer>();
  const pending = new Map<string, Buffer[]>();
  const send = vi.fn(async (command: unknown) => {
    if (command instanceof PutObjectCommand) {
      objects.set(command.input.Key!, Buffer.from(command.input.Body as Buffer));
    } else if (command instanceof GetObjectCommand) {
      const data = objects.get(command.input.Key!);
      if (!data) throw new NoSuchKey({ $metadata: {}, message: "The specified key does not exist." });
      return { Body: Readable.from([data]), ContentLength: data.length };
    } else if (command instanceof DeleteObjectCommand) {
      objects.delete(command.input.Key!);
    } else if (command instanceof CreateMultipartUploadCommand) {
      const UploadId = randomUUID();
      pending.set(UploadId, []);
      return { UploadId };
    } else if (command instanceof UploadPartCommand) {
      pending.get(command.input.UploadId!)![command.input.PartNumber! - 1] = Buffer.from(command.input.Body as Buffer);
      return { ETag: `"part-${command.input.PartNumber}"` };
    } else if (command instanceof CompleteMultipartUploadCommand) {
      objects.set(command.input.Key!, Buffer.concat(pending.get(command.input.UploadId!)!));
      pending.delete(command.input.UploadId!);
    } else if (command instanceof AbortMultipartUploadCommand) {
      pending.delete(command.input.UploadId!);
    } else if (command instanceof ListObjectsV2Command) {
      const { Prefix, ContinuationToken } = command.input;
      const keys = [...objects.keys()].filter((key) => key.startsWith(Prefix!) && key > (ContinuationToken ?? "")).sort();
      // One object per page exercises the deletion cursor.
      return { Contents: keys.slice(0, 1).map((Key) => ({ Key })), IsTruncated: keys.length > 1, NextContinuationToken: keys[0] };
    } else if (command instanceof DeleteObjectsCommand) {
      for (const { Key } of command.input.Delete!.Objects!) objects.delete(Key!);
    } else {
      throw new Error("Unexpected S3 command");
    }
    return {};
  });
  vi.spyOn(client, "send").mockImplementation(send);
  return { store: new S3ArtifactStore(settings.s3, client), send, objects, pending };
}

test("selects S3 with explicit credentials and rejects endpoint credentials without echoing them", async () => {
  const settings = readArtifactSettings(environment);
  expect(settings).toMatchObject({ store: "s3", s3: { bucket: "artifacts-test", region: "garage", pathStyle: true } });
  expect(await openArtifactStore(settings)).toBeInstanceOf(S3ArtifactStore);
  expect(() => readArtifactSettings({ ...environment, S3_SECRET_ACCESS_KEY: "" })).toThrow("S3_SECRET_ACCESS_KEY is required");
  expect(() => readArtifactSettings({ ...environment, S3_PATH_STYLE: "yes" })).toThrow("S3_PATH_STYLE must be true or false");
  expect(() => readArtifactSettings({ ...environment, S3_ENDPOINT: "http://user:sentinel-secret@localhost" }))
    .toThrow(/^S3_ENDPOINT must be an HTTP\(S\) URL without credentials, query, or fragment$/);
});

test("stores server-issued keys, returns SHA-256 and a head, and scopes streaming reads and deletion", async () => {
  const { store, objects } = fakeS3();
  const first = Uint8Array.of(0, 255);
  const tail = Uint8Array.of(5);
  const input = { userId, maxBytes: 3, expectedBytes: 3 };
  const stored = await store.put({ ...input, bytes: bytes(first, tail) });
  const expected = Uint8Array.of(0, 255, 5);
  expect(stored).toMatchObject({ sizeBytes: 3, head: expected, sha256: createHash("sha256").update(expected).digest("hex") });
  expect(objects.has(`artifacts/${userId}/${stored.storageKey}`)).toBe(true);
  const key = { userId, storageKey: stored.storageKey };
  const result = await store.get(key);
  expect(result?.sizeBytes).toBe(3);
  expect(new Uint8Array(await new Response(result!.stream).arrayBuffer())).toEqual(expected);
  expect(await store.get({ ...key, userId: otherUser })).toBeNull();
  await store.remove({ ...key, userId: otherUser });
  await expect(store.get({ ...key, storageKey: "../escape" })).rejects.toThrow("identifier");
  await expect(store.removeUser("..")).rejects.toThrow("identifier");
  expect(objects.size).toBe(1);
  await store.remove(key);
  await store.remove(key);
  expect(await store.get(key)).toBeNull();

  await store.put({ userId, maxBytes: 3, bytes: bytes(first) });
  await store.put({ userId, maxBytes: 3, bytes: bytes(tail) });
  await store.put({ userId: otherUser, maxBytes: 3, bytes: bytes() });
  await store.removeUser(userId);
  await store.removeUser(userId);
  expect([...objects.keys()]).toEqual([expect.stringContaining(`artifacts/${otherUser}/`)]);
});

test("streams bounded multipart writes and aborts before publishing on a short or oversized source", async () => {
  const { store, send, objects, pending } = fakeS3();
  const part = Buffer.alloc(partBytes, 42);
  const end = Uint8Array.of(255);
  const input = { userId, maxBytes: partBytes + 1, expectedBytes: partBytes + 1 };
  await expect(store.put({ ...input, bytes: bytes(part, end, end) })).rejects.toBeInstanceOf(ArtifactTooLargeError);
  await expect(store.put({ ...input, bytes: bytes(part) })).rejects.toThrow("Incomplete artifact upload");
  expect(pending.size).toBe(0);
  expect(objects.size).toBe(0);
  const stored = await store.put({ ...input, bytes: bytes(part, end) });
  expect(stored.head).toEqual(new Uint8Array(part.subarray(0, 512)));
  expect(stored.sha256).toBe(createHash("sha256").update(part).update(end).digest("hex"));
  expect(pending.size).toBe(0);
  expect(send.mock.calls.filter(([command]) => command instanceof AbortMultipartUploadCommand)).toHaveLength(2);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ input: expect.objectContaining({
    MultipartUpload: { Parts: [{ PartNumber: 1, ETag: '"part-1"' }, { PartNumber: 2, ETag: '"part-2"' }] },
  }) }), expect.anything());
});

test("aborts a multipart upload while the producer is waiting on the next chunk", async () => {
  const { store, objects, pending } = fakeS3();
  const controller = new AbortController();
  let reading!: () => void;
  let unblock!: () => void;
  const started = new Promise<void>((resolve) => { reading = resolve; });
  const blocked = new Promise<void>((resolve) => { unblock = resolve; });
  async function* interrupted() {
    yield Buffer.alloc(partBytes);
    reading();
    await blocked;
  }
  const upload = store.put({ userId, bytes: interrupted(), maxBytes: partBytes, signal: controller.signal });
  const aborted = expect(upload).rejects.toMatchObject({ name: "AbortError" });
  try {
    await started;
    expect(pending.size).toBe(1);
    controller.abort();
    await aborted;
    expect(pending.size).toBe(0);
    expect(objects.size).toBe(0);
  } finally {
    unblock();
  }
});

test("does not expose S3 request diagnostics or turn them into a missing object", async () => {
  const { store, send } = fakeS3();
  send.mockRejectedValueOnce(new Error("private diagnostics"));
  await expect(store.get({ userId, storageKey: randomUUID() })).rejects.toThrow(/^Artifact storage request failed$/);
});

test("deletes a small object when cancellation races its publication", async () => {
  const { store, send, objects } = fakeS3();
  const controller = new AbortController();
  const publish = send.getMockImplementation()!;
  send.mockImplementationOnce(async (command) => {
    const result = await publish(command);
    controller.abort();
    return result;
  });
  await expect(store.put({ userId, bytes: bytes(Uint8Array.of(42)), maxBytes: 1, signal: controller.signal }))
    .rejects.toMatchObject({ name: "AbortError" });
  expect(objects.size).toBe(0);
});

test.skipIf(process.env.VERIFY_S3 !== "1")("independent stores share Garage objects and remove interrupted uploads", async () => {
  const settings = readArtifactSettings({ ...process.env, ARTIFACT_STORE: "s3" });
  if (settings.store !== "s3") throw new Error("Expected S3 settings");
  const { endpoint, region, pathStyle, accessKeyId, secretAccessKey, bucket } = settings.s3;
  const client = new S3Client({ endpoint, region, forcePathStyle: pathStyle, credentials: { accessKeyId, secretAccessKey },
    requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED" });
  const writer = new S3ArtifactStore(settings.s3, client);
  const reader = (await openArtifactStore(settings))!;
  const id = randomUUID();
  const part = Buffer.alloc(partBytes, 42);
  const end = Uint8Array.of(255);
  const input = { userId: id, maxBytes: partBytes + 1, expectedBytes: partBytes + 1 };
  try {
    const controller = new AbortController();
    async function* interrupted() {
      yield part;
      controller.abort();
      yield end;
    }
    await expect(writer.put({ ...input, bytes: interrupted(), signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    const { Uploads } = await client.send(new ListMultipartUploadsCommand({ Bucket: bucket, Prefix: `artifacts/${id}/` }));
    expect(Uploads ?? []).toEqual([]);
    const stored = await writer.put({ ...input, bytes: bytes(part, end) });
    const blob = await reader.get({ userId: id, storageKey: stored.storageKey });
    expect(blob?.sizeBytes).toBe(partBytes + 1);
    expect(createHash("sha256").update(Buffer.from(await new Response(blob!.stream).arrayBuffer())).digest("hex")).toBe(stored.sha256);
    expect(await reader.get({ userId: otherUser, storageKey: stored.storageKey })).toBeNull();
    await reader.removeUser(id);
    expect(await writer.get({ userId: id, storageKey: stored.storageKey })).toBeNull();
  } finally {
    client.destroy();
    await reader.removeUser(id);
  }
});
