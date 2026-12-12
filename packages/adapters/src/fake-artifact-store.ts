import { createHash, randomUUID } from "node:crypto";
import { ARTIFACT_MAX_BYTES, type ArtifactStore, ArtifactTooLargeError } from "@ownbot/adapter-kit";

export class FakeArtifactStore implements ArtifactStore {
  private readonly blobs = new Map<string, Map<string, Uint8Array>>();

  async put({ userId, bytes, maxBytes }: Parameters<ArtifactStore["put"]>[0]) {
    const chunks: Uint8Array[] = [];
    let sizeBytes = 0;
    for await (const chunk of bytes) {
      sizeBytes += chunk.length;
      if (sizeBytes > Math.min(maxBytes, ARTIFACT_MAX_BYTES)) throw new ArtifactTooLargeError();
      chunks.push(chunk.slice());
    }
    const blob = Buffer.concat(chunks, sizeBytes);
    const storageKey = randomUUID();
    const entries = this.blobs.get(userId) ?? new Map<string, Uint8Array>();
    entries.set(storageKey, blob);
    this.blobs.set(userId, entries);
    return { storageKey, sizeBytes, sha256: createHash("sha256").update(blob).digest("hex"), head: blob.subarray(0, 512) };
  }

  async get({ userId, storageKey }: Parameters<ArtifactStore["get"]>[0]) {
    const bytes = this.blobs.get(userId)?.get(storageKey);
    if (!bytes) return null;
    return { sizeBytes: bytes.length, stream: new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(Uint8Array.from(bytes)); controller.close(); },
    }) };
  }

  async remove({ userId, storageKey }: Parameters<ArtifactStore["remove"]>[0]) {
    this.blobs.get(userId)?.delete(storageKey);
  }

  async removeUser(userId: string) {
    this.blobs.delete(userId);
  }
}
