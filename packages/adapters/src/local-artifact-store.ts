import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, open, rename, rm, statfs } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  ARTIFACT_MAX_BYTES, type ArtifactStore, ArtifactSpaceError, ArtifactTooLargeError, DEFAULT_FILE_FREE_SPACE_RESERVE_BYTES, DEFAULT_MEMBER_FILE_MAX_BYTES, fileByteSetting,
} from "@ownbot/adapter-kit";
import { artifactStorageId } from "./artifact-storage-key.ts";
import type { S3ArtifactSettings } from "./s3-artifact-store.ts";

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

async function requireDirectory(path: string): Promise<void> {
  if (!(await lstat(path)).isDirectory()) throw new Error("Invalid artifact storage directory");
}

export class LocalArtifactStore implements ArtifactStore {
  private reserved = 0;
  private constructor(
    private readonly root: string,
    private readonly reserveBytes: number,
    private readonly freeBytes: () => Promise<number>,
  ) {}

  static async open(root: string, reserveBytes = DEFAULT_FILE_FREE_SPACE_RESERVE_BYTES, freeBytes?: () => Promise<number>): Promise<LocalArtifactStore> {
    const absolute = resolve(root);
    await mkdir(absolute, { recursive: true, mode: 0o700 });
    await requireDirectory(absolute);
    await access(absolute, constants.R_OK | constants.W_OK | constants.X_OK);
    return new LocalArtifactStore(absolute, reserveBytes, freeBytes ?? (async () => {
      const { bavail, bsize } = await statfs(absolute);
      return bavail * bsize;
    }));
  }

  async put({ userId, bytes, maxBytes, expectedBytes, signal }: Parameters<ArtifactStore["put"]>[0]) {
    const dir = join(this.root, artifactStorageId(userId));
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await requireDirectory(dir);
    const storageKey = randomUUID();
    const tmp = join(dir, `.tmp-${storageKey}`);
    let reservation = expectedBytes ?? 0;
    if (reservation > maxBytes) throw new ArtifactTooLargeError();
    if (await this.freeBytes() < this.reserveBytes + this.reserved + reservation) throw new ArtifactSpaceError();
    this.reserved += reservation;
    try {
      const fd = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      const hash = createHash("sha256");
      const head = new Uint8Array(512);
      let sizeBytes = 0;
      try {
        try {
          for await (const chunk of bytes) {
            signal?.throwIfAborted();
            const next = sizeBytes + chunk.length;
            if (next > (expectedBytes ?? maxBytes) || next > maxBytes) throw new ArtifactTooLargeError();
            if (sizeBytes < head.length) head.set(chunk.subarray(0, head.length - sizeBytes), sizeBytes);
            hash.update(chunk);
            let offset = 0;
            while (offset < chunk.length) {
              const length = Math.min(64 * 1024, chunk.length - offset);
              const extra = Math.max(0, length - reservation);
              if (await this.freeBytes() < this.reserveBytes + this.reserved + extra) throw new ArtifactSpaceError();
              this.reserved += extra;
              reservation += extra;
              const written = await fd.write(chunk, offset, length);
              if (written.bytesWritten === 0) throw new Error("Artifact write made no progress");
              this.reserved -= written.bytesWritten;
              reservation -= written.bytesWritten;
              offset += written.bytesWritten;
            }
            sizeBytes = next;
          }
          signal?.throwIfAborted();
          if (expectedBytes !== undefined && sizeBytes !== expectedBytes) throw new Error("Incomplete artifact upload");
          await fd.sync();
        } finally {
          await fd.close();
        }
        signal?.throwIfAborted();
        await rename(tmp, join(dir, storageKey));
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => {});
        throw error;
      }
      return { storageKey, sizeBytes, sha256: hash.digest("hex"), head: head.subarray(0, sizeBytes) };
    } finally {
      this.reserved -= reservation;
    }
  }

  async get({ userId, storageKey }: Parameters<ArtifactStore["get"]>[0]) {
    const key = artifactStorageId(storageKey);
    const dir = join(this.root, artifactStorageId(userId));
    try {
      await requireDirectory(dir);
      const fd = await open(join(dir, key), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await fd.stat();
        if (!info.isFile()) throw new Error("Invalid artifact storage file");
        return { sizeBytes: info.size, stream: Readable.toWeb(fd.createReadStream()) as ReadableStream<Uint8Array> };
      } catch (error) {
        await fd.close();
        throw error;
      }
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }

  async remove({ userId, storageKey }: Parameters<ArtifactStore["remove"]>[0]): Promise<void> {
    const key = artifactStorageId(storageKey);
    const dir = join(this.root, artifactStorageId(userId));
    try {
      await requireDirectory(dir);
      await rm(join(dir, key), { force: true });
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }

  async removeUser(userId: string): Promise<void> {
    await rm(join(this.root, artifactStorageId(userId)), { recursive: true, force: true });
  }
}

type ArtifactBackend = { store: "local" } | { store: "s3"; s3: S3ArtifactSettings };

export async function openArtifactStore(settings: (ArtifactBackend | { store?: undefined }) & { artifactsDir: string; fileFreeSpaceReserveBytes?: number }): Promise<ArtifactStore | undefined> {
  if (settings.store === "s3") {
    const { S3ArtifactStore } = await import("./s3-artifact-store.ts");
    return new S3ArtifactStore(settings.s3);
  }
  return LocalArtifactStore.open(settings.artifactsDir, settings.fileFreeSpaceReserveBytes).catch(() => undefined);
}

function readArtifactBackend(source: NodeJS.ProcessEnv): ArtifactBackend {
  const store = source.ARTIFACT_STORE?.trim() || "local";
  if (store === "local") return { store };
  if (store !== "s3") throw new Error("ARTIFACT_STORE must be local or s3");

  const required = (name: string) => {
    const value = source[name]?.trim();
    if (!value) throw new Error(`${name} is required with ARTIFACT_STORE=s3`);
    return value;
  };
  const endpoint = URL.parse(required("S3_ENDPOINT"));
  if (!endpoint || !["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("S3_ENDPOINT must be an HTTP(S) URL without credentials, query, or fragment");
  }
  const pathStyle = source.S3_PATH_STYLE?.trim() || "false";
  if (pathStyle !== "true" && pathStyle !== "false") throw new Error("S3_PATH_STYLE must be true or false");
  return { store, s3: {
    endpoint: endpoint.href,
    bucket: required("S3_BUCKET"),
    region: source.S3_REGION?.trim() || "us-east-1",
    accessKeyId: required("S3_ACCESS_KEY_ID"),
    secretAccessKey: required("S3_SECRET_ACCESS_KEY"),
    pathStyle: pathStyle === "true",
  } };
}

export function readArtifactSettings(source: NodeJS.ProcessEnv) {
  const backend = readArtifactBackend(source);
  const max = fileByteSetting(source.ARTIFACT_MAX_BYTES, ARTIFACT_MAX_BYTES, "ARTIFACT_MAX_BYTES");
  if (!max) throw new Error("ARTIFACT_MAX_BYTES must be positive when set");
  return {
    ...backend,
    artifactsDir: resolve(fileURLToPath(new URL("../../../", import.meta.url)), source.ARTIFACTS_DIR?.trim() || "data/artifacts"),
    artifactMaxBytes: max,
    memberFileMaxBytes: fileByteSetting(source.MEMBER_FILE_MAX_BYTES, DEFAULT_MEMBER_FILE_MAX_BYTES, "MEMBER_FILE_MAX_BYTES") || ARTIFACT_MAX_BYTES,
    fileFreeSpaceReserveBytes: fileByteSetting(source.FILE_FREE_SPACE_RESERVE_BYTES, DEFAULT_FILE_FREE_SPACE_RESERVE_BYTES, "FILE_FREE_SPACE_RESERVE_BYTES"),
  };
}
