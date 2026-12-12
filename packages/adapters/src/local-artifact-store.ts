import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { type ArtifactStore, ArtifactTooLargeError } from "@ownbot/adapter-kit";
import { ARTIFACT_MAX_BYTES } from "@ownbot/adapter-kit";

function uuid(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new Error("Invalid artifact storage identifier");
  }
  return value.toLowerCase();
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

async function requireDirectory(path: string): Promise<void> {
  if (!(await lstat(path)).isDirectory()) throw new Error("Invalid artifact storage directory");
}

export class LocalArtifactStore implements ArtifactStore {
  private constructor(private readonly root: string) {}

  static async open(root: string): Promise<LocalArtifactStore> {
    const absolute = resolve(root);
    await mkdir(absolute, { recursive: true, mode: 0o700 });
    await requireDirectory(absolute);
    await access(absolute, constants.R_OK | constants.W_OK | constants.X_OK);
    return new LocalArtifactStore(absolute);
  }

  async put({ userId, bytes, maxBytes }: Parameters<ArtifactStore["put"]>[0]) {
    const dir = join(this.root, uuid(userId));
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await requireDirectory(dir);
    const storageKey = randomUUID();
    const tmp = join(dir, `.tmp-${storageKey}`);
    const fd = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const hash = createHash("sha256");
    const head = new Uint8Array(512);
    let sizeBytes = 0;
    try {
      try {
        for await (const chunk of bytes) {
          const next = sizeBytes + chunk.length;
          if (next > Math.min(maxBytes, ARTIFACT_MAX_BYTES)) throw new ArtifactTooLargeError();
          if (sizeBytes < head.length) head.set(chunk.subarray(0, head.length - sizeBytes), sizeBytes);
          hash.update(chunk);
          let offset = 0;
          while (offset < chunk.length) {
            const written = await fd.write(chunk, offset, chunk.length - offset);
            if (written.bytesWritten === 0) throw new Error("Artifact write made no progress");
            offset += written.bytesWritten;
          }
          sizeBytes = next;
        }
        await fd.sync();
      } finally {
        await fd.close();
      }
      await rename(tmp, join(dir, storageKey));
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
    return { storageKey, sizeBytes, sha256: hash.digest("hex"), head: head.subarray(0, sizeBytes) };
  }

  async get({ userId, storageKey }: Parameters<ArtifactStore["get"]>[0]) {
    const key = uuid(storageKey);
    const dir = join(this.root, uuid(userId));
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
    const key = uuid(storageKey);
    const dir = join(this.root, uuid(userId));
    try {
      await requireDirectory(dir);
      await rm(join(dir, key), { force: true });
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }

  async removeUser(userId: string): Promise<void> {
    await rm(join(this.root, uuid(userId)), { recursive: true, force: true });
  }
}

export async function openArtifactStore(settings: { artifactsDir: string }): Promise<LocalArtifactStore | undefined> {
  return LocalArtifactStore.open(settings.artifactsDir).catch(() => undefined);
}

export function readArtifactSettings(source: NodeJS.ProcessEnv) {
  const max = Number(source.ARTIFACT_MAX_BYTES ?? ARTIFACT_MAX_BYTES);
  if (!Number.isSafeInteger(max) || max < 1 || max > ARTIFACT_MAX_BYTES) {
    throw new Error(`ARTIFACT_MAX_BYTES must be between 1 and ${ARTIFACT_MAX_BYTES}`);
  }
  return {
    artifactsDir: resolve(fileURLToPath(new URL("../../../", import.meta.url)), source.ARTIFACTS_DIR?.trim() || "data/artifacts"),
    artifactMaxBytes: max,
  };
}
