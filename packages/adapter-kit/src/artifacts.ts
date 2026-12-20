export interface ArtifactStore {
  put(input: { userId: string; bytes: AsyncIterable<Uint8Array>; maxBytes: number; expectedBytes?: number; signal?: AbortSignal }): Promise<{
    storageKey: string; sizeBytes: number; sha256: string; head: Uint8Array;
  }>;
  get(input: { userId: string; storageKey: string }): Promise<{ sizeBytes: number; stream: ReadableStream<Uint8Array> } | null>;
  remove(input: { userId: string; storageKey: string }): Promise<void>;
  removeUser(userId: string): Promise<void>;
}

export class ArtifactTooLargeError extends Error {
  constructor() {
    super("Artifact exceeds the byte limit");
    this.name = "ArtifactTooLargeError";
  }
}

export {
  ARTIFACT_MAX_BYTES, ARTIFACT_TRANSFER_TIMEOUT_MS, DEFAULT_FILE_FREE_SPACE_RESERVE_BYTES, DEFAULT_MEMBER_FILE_MAX_BYTES, fileByteSetting, fileTransferIdle,
} from "@ownbot/contracts";

export class ArtifactSpaceError extends Error {
  constructor() {
    super("The transfer would exceed the storage free-space reserve.");
    this.name = "ArtifactSpaceError";
  }
}
