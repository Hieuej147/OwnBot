import { type ArtifactStore, ArtifactTooLargeError, ArtifactSpaceError, SandboxRequestError, SandboxUnavailableError } from "@ownbot/adapter-kit";
import { UserComputerError } from "./user-computer-gateway.ts";
import { ARTIFACT_MAX_BYTES } from "@ownbot/contracts";
import { ArtifactError, type Db, artifactName, artifactNameAndType, getArtifactByOperation, insertArtifactVersions, isArtifactText, validateArtifactSignature, validateArtifactText } from "@ownbot/db";

type VersionInput = Parameters<typeof insertArtifactVersions>[2][number];
type ArtifactRow = NonNullable<Awaited<ReturnType<typeof getArtifactByOperation>>>;
export type StagedArtifact = { row: ArtifactRow } | { input: VersionInput };

type ArtifactInput = Omit<VersionInput, "mediaType" | "sizeBytes" | "sha256" | "storageKey"> & {
  sniffImage?: boolean;
  classifyMedia?: (head: Uint8Array) => ReturnType<typeof artifactNameAndType>;
  opaque?: boolean;
  expectedBytes?: number;
  bytes: AsyncIterable<Uint8Array> | (() => Promise<AsyncIterable<Uint8Array>>);
};

/** Read and validate the file while holding the sender's computer lease. */
export async function stageArtifactVersion(store: ArtifactStore, input: ArtifactInput, maxBytes = ARTIFACT_MAX_BYTES): Promise<{ input: VersionInput }> {
  const { userId, bytes, sniffImage, classifyMedia, opaque, expectedBytes, ...version } = input;
  const declared = opaque ? { name: artifactName(input.name), mediaType: "application/octet-stream" as const }
    : sniffImage || classifyMedia ? undefined : artifactNameAndType(input.name);
  let sniffed: ReturnType<typeof artifactNameAndType> | undefined;
  let stored: Awaited<ReturnType<ArtifactStore["put"]>>;
  try {
    const stream = typeof bytes === "function" ? await bytes() : bytes;
    const checked = declared
      ? (isArtifactText(declared.mediaType) ? validateArtifactText(stream) : stream)
      : inspectArtifactStream(stream, (head) => {
          sniffed = classifyMedia?.(head) ?? artifactNameAndType(input.name, head);
          return sniffed.mediaType;
        }, 512);
    stored = await store.put({ userId, bytes: checked, maxBytes, expectedBytes, signal: input.signal });
  } catch (error) {
    input.signal?.throwIfAborted();
    if (error instanceof ArtifactSpaceError) throw new ArtifactError("insufficient_space");
    if (error instanceof ArtifactTooLargeError) throw new ArtifactError("too_large");
    if (error instanceof UserComputerError || error instanceof ArtifactError || error instanceof SandboxRequestError || error instanceof SandboxUnavailableError) throw error;
    throw new ArtifactError("storage_unavailable");
  }
  try {
    const format = declared ?? sniffed;
    if (!format) throw new ArtifactError("storage_unavailable");
    validateArtifactSignature(format.mediaType, stored.head);
    const { storageKey, sizeBytes, sha256 } = stored;
    return { input: { ...version, userId, ...format, storageKey, sizeBytes, sha256 } };
  } catch (error) {
    await store.remove({ userId, storageKey: stored.storageKey }).catch(() => {});
    throw error;
  }
}

/** Sniff a bounded prefix and replay it into the same stream the store consumes. */
async function* inspectArtifactStream(
  bytes: AsyncIterable<Uint8Array>, classify: (head: Uint8Array) => ReturnType<typeof artifactNameAndType>["mediaType"],
  prefixBytes: number,
): AsyncIterable<Uint8Array> {
  const iterator = bytes[Symbol.asyncIterator]();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < prefixBytes) {
      const next = await iterator.next();
      if (next.done) break;
      if (!next.value.length) continue;
      chunks.push(next.value);
      size += next.value.length;
    }
    const head = Buffer.concat(chunks.map((chunk) => chunk.subarray(0, prefixBytes)), Math.min(size, prefixBytes));
    const mediaType = classify(head);
    async function* replay() {
      yield* chunks;
      for (let next = await iterator.next(); !next.done; next = await iterator.next()) yield next.value;
    }
    yield* isArtifactText(mediaType) ? validateArtifactText(replay()) : replay();
  } finally {
    await iterator.return?.();
  }
}

export async function discardStagedArtifacts(store: ArtifactStore, staged: StagedArtifact[], kept = new Set<string>()) {
  await Promise.all(staged.flatMap((artifact) => {
    if ("row" in artifact || kept.has(artifact.input.storageKey)) return [];
    const { userId, storageKey } = artifact.input;
    return [store.remove({ userId, storageKey }).catch(() => {})];
  }));
}

/** Commit the validated set together, dropping duplicate blobs when an operation raced a replay. */
export async function commitArtifactVersions(db: Db, store: ArtifactStore, userId: string, staged: StagedArtifact[]) {
  const kept = new Set<string>();
  try {
    const inserted = await insertArtifactVersions(db, userId, staged.flatMap((file) => "input" in file ? [file.input] : []));
    for (const row of inserted) kept.add(row.storageKey);
    let index = 0;
    return staged.map((file) => "row" in file ? file.row : inserted[index++]!);
  } finally {
    await discardStagedArtifacts(store, staged, kept);
  }
}

export async function createArtifactVersion(db: Db, store: ArtifactStore, input: ArtifactInput, maxBytes = ARTIFACT_MAX_BYTES) {
  const existing = await getArtifactByOperation(db, input.userId, input.operationKey);
  if (existing) return existing;
  const file = await stageArtifactVersion(store, input, maxBytes);
  const [row] = await commitArtifactVersions(db, store, input.userId, [file]);
  return row!;
}
