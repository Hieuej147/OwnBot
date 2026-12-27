import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand,
  DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command, type ListObjectsV2CommandOutput,
  type CompletedPart, NoSuchKey, PutObjectCommand, S3Client, UploadPartCommand,
} from "@aws-sdk/client-s3";
import { type ArtifactStore, ArtifactTooLargeError } from "@ownbot/adapter-kit";
import { artifactStorageId } from "./artifact-storage-key.ts";

export interface S3ArtifactSettings {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  pathStyle: boolean;
}

const PART_BYTES = 16 * 1024 * 1024;
const MAX_PARTS = 10_000;
const REQUEST_TIMEOUT_MS = 60_000;

class MissingArtifactObject extends Error {}

async function request<T>(send: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), REQUEST_TIMEOUT_MS).unref();
  try {
    return await send(signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof NoSuchKey) throw new MissingArtifactObject("Artifact object is missing");
    // S3 errors can contain endpoint details and signed request data.
    throw new Error("Artifact storage request failed");
  } finally {
    clearTimeout(timer);
  }
}

async function* uploadBytes(bytes: AsyncIterable<Uint8Array>, signal?: AbortSignal) {
  if (!signal) return yield* bytes;
  const source = bytes[Symbol.asyncIterator]();
  let finished = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      let onAbort!: () => void;
      const interrupted = new Promise<never>((_, reject) => { onAbort = () => reject(signal.reason); });
      signal.addEventListener("abort", onAbort, { once: true });
      const next = await Promise.race([interrupted, Promise.resolve().then(() => source.next())])
        .finally(() => signal.removeEventListener("abort", onAbort));
      if (next.done) {
        finished = true;
        return;
      }
      yield next.value;
    }
  } finally {
    if (!finished) {
      const closed = Promise.resolve().then(() => source.return?.()).catch(() => {});
      // Cancellation must release S3 state even if a producer is stalled in next().
      if (!signal.aborted) await closed;
    }
  }
}

export class S3ArtifactStore implements ArtifactStore {
  private readonly bucket: string;
  private readonly client: S3Client;

  constructor(settings: S3ArtifactSettings, client?: S3Client) {
    this.bucket = settings.bucket;
    this.client = client ?? new S3Client({
      endpoint: settings.endpoint,
      region: settings.region,
      forcePathStyle: settings.pathStyle,
      credentials: { accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey },
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    });
  }

  async put({ userId, bytes, maxBytes, expectedBytes, signal }: Parameters<ArtifactStore["put"]>[0]) {
    const storageKey = randomUUID();
    const target = this.target(userId, storageKey);
    const limit = Math.min(maxBytes, PART_BYTES * MAX_PARTS);
    if (expectedBytes !== undefined && expectedBytes > limit) throw new ArtifactTooLargeError();

    const hash = createHash("sha256");
    const head = new Uint8Array(512);
    const parts: CompletedPart[] = [];
    let sizeBytes = 0;
    let buffered = 0;
    let buffer = Buffer.alloc(0);
    let uploadId: string | undefined;
    let publicationAttempted = false;

    const takeBuffer = () => {
      const body = buffer.subarray(0, buffered);
      buffered = 0;
      return body;
    };
    const uploadPart = async (Body: Buffer, UploadId: string) => {
      const PartNumber = parts.length + 1;
      const { ETag } = await request((abortSignal) => this.client.send(new UploadPartCommand({
        ...target, UploadId, PartNumber, Body, ContentLength: Body.length,
      }), { abortSignal }), signal);
      if (!ETag) throw new Error("Artifact storage did not acknowledge the upload part");
      parts.push({ ETag, PartNumber });
    };

    try {
      for await (const chunk of uploadBytes(bytes, signal)) {
        signal?.throwIfAborted();
        const next = sizeBytes + chunk.length;
        if (next > limit || next > (expectedBytes ?? limit)) throw new ArtifactTooLargeError();
        if (sizeBytes < head.length) head.set(chunk.subarray(0, head.length - sizeBytes), sizeBytes);
        hash.update(chunk);
        sizeBytes = next;

        for (let offset = 0; offset < chunk.length;) {
          const length = Math.min(PART_BYTES - buffered, chunk.length - offset);
          if (buffered + length > buffer.length) {
            const grown = Buffer.allocUnsafe(Math.min(PART_BYTES, Math.max(64 * 1024, buffered + length, buffer.length * 2)));
            grown.set(buffer.subarray(0, buffered));
            buffer = grown;
          }
          buffer.set(chunk.subarray(offset, offset + length), buffered);
          buffered += length;
          offset += length;
          if (buffered !== PART_BYTES) continue;
          if (!uploadId) {
            signal?.throwIfAborted();
            // Keep waiting for the upload ID so cancellation can clean it up.
            const started = await request((abortSignal) => this.client.send(new CreateMultipartUploadCommand(target), { abortSignal }));
            uploadId = started.UploadId;
            if (!uploadId) throw new Error("Artifact storage did not start the multipart upload");
          }
          await uploadPart(takeBuffer(), uploadId);
        }
      }
      signal?.throwIfAborted();
      if (expectedBytes !== undefined && sizeBytes !== expectedBytes) throw new Error("Incomplete artifact upload");

      if (uploadId) {
        if (buffered) await uploadPart(takeBuffer(), uploadId);
        signal?.throwIfAborted();
        publicationAttempted = true;
        // Let publication settle before deleting on cancellation, so the delete follows the write.
        await request((abortSignal) => this.client.send(new CompleteMultipartUploadCommand({
          ...target, UploadId: uploadId, MultipartUpload: { Parts: parts },
        }), { abortSignal }));
      } else {
        const Body = takeBuffer();
        publicationAttempted = true;
        await request((abortSignal) => this.client.send(new PutObjectCommand({
          ...target, Body, ContentLength: Body.length,
        }), { abortSignal }));
      }
      signal?.throwIfAborted();
      return { storageKey, sizeBytes, sha256: hash.digest("hex"), head: head.subarray(0, sizeBytes) };
    } catch (error) {
      if (uploadId) {
        await request((abortSignal) => this.client.send(new AbortMultipartUploadCommand({
          ...target, UploadId: uploadId,
        }), { abortSignal })).catch(() => {});
      }
      // A dropped response may hide a successful PutObject or multipart completion.
      if (publicationAttempted) await this.remove({ userId, storageKey }).catch(() => {});
      throw error;
    }
  }

  async get({ userId, storageKey }: Parameters<ArtifactStore["get"]>[0]) {
    const target = this.target(userId, storageKey);
    try {
      const { Body, ContentLength } = await request((abortSignal) => this.client.send(new GetObjectCommand(target), { abortSignal }));
      if (!(Body instanceof Readable)) throw new Error("Artifact storage returned no download stream");
      if (ContentLength === undefined) {
        Body.destroy();
        throw new Error("Artifact storage returned no download length");
      }
      const stream = Readable.toWeb(Body, { strategy: { highWaterMark: 64 * 1024, size: (chunk: Uint8Array) => chunk.byteLength } });
      return { sizeBytes: ContentLength, stream: stream as ReadableStream<Uint8Array> };
    } catch (error) {
      if (error instanceof MissingArtifactObject) return null;
      throw error;
    }
  }

  async remove({ userId, storageKey }: Parameters<ArtifactStore["remove"]>[0]): Promise<void> {
    const target = this.target(userId, storageKey);
    await request((abortSignal) => this.client.send(new DeleteObjectCommand(target), { abortSignal }));
  }

  async removeUser(userId: string): Promise<void> {
    const Bucket = this.bucket;
    const Prefix = this.userPrefix(userId);
    let ContinuationToken: string | undefined;
    do {
      const page: ListObjectsV2CommandOutput = await request((abortSignal) => this.client.send(new ListObjectsV2Command({
        Bucket, Prefix, ContinuationToken,
      }), { abortSignal }));
      const Objects = (page.Contents ?? []).flatMap(({ Key }) => Key?.startsWith(Prefix) ? [{ Key }] : []);
      if (Objects.length) {
        const { Errors } = await request((abortSignal) => this.client.send(new DeleteObjectsCommand({
          Bucket, Delete: { Objects, Quiet: true },
        }), { abortSignal }));
        if (Errors?.some(({ Code }) => Code !== "NoSuchKey")) throw new Error("Artifact storage could not delete all listed objects");
      }
      ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
      if (page.IsTruncated && !ContinuationToken) throw new Error("Artifact storage did not return a continuation token");
    } while (ContinuationToken);
  }

  private userPrefix(userId: string): string {
    return `artifacts/${artifactStorageId(userId)}/`;
  }

  private target(userId: string, storageKey: string) {
    return { Bucket: this.bucket, Key: this.userPrefix(userId) + artifactStorageId(storageKey) };
  }
}
