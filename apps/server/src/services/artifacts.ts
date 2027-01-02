import type { ArtifactStore } from "@ownbot/adapter-kit";
import { ARTIFACT_INLINE_MAX_BYTES, DEFAULT_MEMBER_FILE_MAX_BYTES, fileTransferIdle, artifactMediaTypeForName, ArtifactNameSchema, ArtifactListSchema, type ArtifactListQuery, ArtifactSummarySchema, AttachmentSchema, CHAT_UPLOAD_OPERATION_PREFIX, ChatUploadConfigSchema, HTML_PAGE_OPERATION_PREFIX, HTML_RENDER_MAX_BYTES, VISUAL_MEDIA_LIMITS, VISUAL_MEDIA_OPERATION_PREFIX, isInlineArtifactMedia } from "@ownbot/contracts";
import { ArtifactError, type Db, artifactName, attachmentFromArtifact, chatUploadOperationKey, getAccessibleBot, getArtifact, getHostOwnerId, listLibraryArtifacts, isArtifactText, removePendingChatUpload } from "@ownbot/db";
import { createArtifactVersion } from "@ownbot/runner/services/artifacts.ts";
import { logEvent } from "@ownbot/runner/logging/logger.ts";
import { fileContentSafetyHeaders, filePreviewResponse } from "./file-preview.ts";

function disposition(name: string, inline: boolean): string {
  const fallback = name.normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^\x20-\x7e]|["\\/]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${inline ? "inline" : "attachment"}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function mediaRange(range: string, size: number): { start: number; end: number } | null | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match || (!match[1] && !match[2])) return;
  const first = Number(match[1]);
  const last = Number(match[2]);
  const start = match[1] ? first : Math.max(0, size - last);
  const end = match[1] && match[2] ? Math.min(size - 1, last) : size - 1;
  return start <= end && start < size ? { start, end } : null;
}

/** Serve the selected bytes through the same authorized storage stream and cancel once complete. */
function rangeStream(body: ReadableStream<Uint8Array>, start: number, end: number): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let offset = 0;
  const cancel = (reason?: unknown) => reader.cancel(reason);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          controller.error(new Error("Artifact ended before the requested range."));
          return;
        }
        const chunkStart = offset;
        offset += value.byteLength;
        if (offset <= start) continue;
        controller.enqueue(value.subarray(Math.max(0, start - chunkStart), Math.min(end + 1 - chunkStart, value.length)));
        if (offset > end) {
          controller.close();
          await cancel().catch(() => {});
        }
        return;
      }
    },
    cancel,
  });
}

async function* uploadBytes(body: ReadableStream<Uint8Array> | null, signal: AbortSignal) {
  if (!body) return;
  const reader = body.getReader();
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      yield value;
    }
  } finally {
    signal.removeEventListener("abort", abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

const MAX_UPLOADS_IN_FLIGHT = 4;

export class ChatUploadError extends Error {
  constructor(readonly code: "bot_archived" | "invalid_body" | "rate_limit") { super(code); }
}

type ArtifactRow = NonNullable<Awaited<ReturnType<typeof getArtifact>>>;

function summaryOf(row: ArtifactRow) {
  const { id, familyId, version, name, mediaType, sizeBytes, sha256, botId, channelId, sourceThreadId, sourceRunId, createdAt } = row;
  return {
    id, familyId, version, name, mediaType, sizeBytes, sha256, botId, channelId,
    source: sourceThreadId && sourceRunId ? { threadId: sourceThreadId, runId: sourceRunId } : null,
    createdAt: createdAt.toISOString(),
  };
}

export function createArtifactService(db: Db, store?: ArtifactStore, operatorMaxBytes = 0, memberMaxBytes = operatorMaxBytes) {
  async function actorLimit(userId: string, knownOwner?: string | null) {
    const hostOwnerId = knownOwner === undefined ? await getHostOwnerId(db) : knownOwner;
    return hostOwnerId === userId ? operatorMaxBytes : Math.min(operatorMaxBytes, memberMaxBytes);
  }
  const uploads = new Map<string, number>();
  const operations = new Map<string, Promise<void>>();

  async function uploadBot(userId: string, botId: string) {
    const bot = await getAccessibleBot(db, { userId, botId });
    if (!bot) throw new ArtifactError("not_found");
    if (bot.archivedAt) throw new ChatUploadError("bot_archived");
  }
  async function open(userId: string, id: string, page = false) {
    const row = await getArtifact(db, userId, id);
    if (!row || (page && (!row.operationKey.startsWith(HTML_PAGE_OPERATION_PREFIX) || row.mediaType !== "text/html" || row.sizeBytes > HTML_RENDER_MAX_BYTES))) {
      throw new ArtifactError("not_found");
    }
    if (!store) throw new ArtifactError("storage_unavailable");
    const blob = await store.get({ userId, storageKey: row.storageKey }).catch(() => { throw new ArtifactError("storage_unavailable"); });
    if (!blob || blob.sizeBytes !== row.sizeBytes) {
      await blob?.stream.cancel();
      logEvent({ event: "artifact.blob_missing" });
      throw new ArtifactError("not_found");
    }
    return { row, blob };
  }

  return {
    async uploadConfig(userId: string, legacy = false, knownOwner?: string | null) {
      const maxBytes = store ? await actorLimit(userId, knownOwner) : 0;
      return ChatUploadConfigSchema.parse({ maxBytes: legacy ? Math.min(maxBytes, DEFAULT_MEMBER_FILE_MAX_BYTES) : maxBytes });
    },
    async upload(userId: string, botId: string, uploadId: string, request: {
      encodedName?: string; contentLength?: string; body: ReadableStream<Uint8Array> | null; signal: AbortSignal;
    }, knownOwner?: string | null) {
      await uploadBot(userId, botId);
      const maxBytes = await actorLimit(userId, knownOwner);
      if (!store || maxBytes <= 0) throw new ArtifactError("storage_unavailable");
      let decoded: string;
      try { decoded = decodeURIComponent(request.encodedName ?? ""); } catch { throw new ArtifactError("invalid_name"); }
      const name = ArtifactNameSchema.safeParse(decoded);
      if (!name.success) throw new ArtifactError("invalid_name");
      const fileName = artifactName(name.data);
      let expectedBytes: number | undefined;
      if (request.contentLength !== undefined) {
        if (!/^\d+$/.test(request.contentLength)) throw new ChatUploadError("invalid_body");
        expectedBytes = Number(request.contentLength);
        if (expectedBytes > maxBytes) throw new ArtifactError("too_large");
      }
      const count = uploads.get(userId) ?? 0;
      if (count >= MAX_UPLOADS_IN_FLIGHT) throw new ChatUploadError("rate_limit");
      uploads.set(userId, count + 1);
      const id = crypto.randomUUID();
      const idle = fileTransferIdle(request.signal);
      const { signal } = idle;
      const operationKey = chatUploadOperationKey(botId, uploadId);
      const key = `${userId}:${operationKey}`;
      const previous = operations.get(key);
      let release!: () => void;
      const done = new Promise<void>((resolve) => { release = resolve; });
      operations.set(key, done);
      try {
        await previous;
        signal.throwIfAborted();
        const row = await createArtifactVersion(db, store, {
          id, userId, botId, channelId: null, name: fileName, operationKey,
          opaque: artifactMediaTypeForName(fileName) === undefined,
          bytes: (async function* () {
            for await (const chunk of uploadBytes(request.body, signal)) {
              idle.progress();
              yield chunk;
            }
          })(), signal, expectedBytes,
        }, maxBytes);
        if (signal.aborted && row.id === id) {
          await removePendingChatUpload(db, { userId, id }, (blob) => store.remove(blob));
        }
        signal.throwIfAborted();
        return AttachmentSchema.parse(attachmentFromArtifact(row));
      } catch (error) {
        if (signal.aborted) throw new ChatUploadError("invalid_body");
        if (error instanceof ArtifactError) throw error;
        logEvent({ event: "artifact.upload_failed" });
        throw new ArtifactError("storage_unavailable");
      } finally {
        idle.close();
        release();
        if (operations.get(key) === done) operations.delete(key);
        const remaining = (uploads.get(userId) ?? 1) - 1;
        if (remaining) uploads.set(userId, remaining);
        else uploads.delete(userId);
      }
    },
    async discardUpload(userId: string, botId: string, uploadId: string) {
      await uploadBot(userId, botId);
      if (!store) throw new ArtifactError("storage_unavailable");
      const removed = await removePendingChatUpload(db, { userId, operationKey: chatUploadOperationKey(botId, uploadId) },
        (blob) => store.remove(blob).catch(() => { throw new ArtifactError("storage_unavailable"); }));
      if (!removed) throw new ArtifactError("not_found");
    },
    async page(userId: string, id: string) {
      const { blob } = await open(userId, id, true);
      return new Response(blob.stream).text();
    },
    async summary(userId: string, id: string) {
      const { row, blob } = await open(userId, id);
      await blob.stream.cancel();
      return ArtifactSummarySchema.parse(summaryOf(row));
    },
    async list(userId: string, query: ArtifactListQuery) {
      const rows = await listLibraryArtifacts(db, { userId, ...query });
      const page = rows.slice(0, query.limit);
      return ArtifactListSchema.parse({
        files: page.map((row) => ({
          ...summaryOf(row), versionCount: row.version, uploaded: row.operationKey.startsWith(CHAT_UPLOAD_OPERATION_PREFIX),
        })),
        nextCursor: rows.length > query.limit ? page.at(-1)!.id : null,
      });
    },
    async content(userId: string, id: string, mode: "download" | "inline" | "preview", range?: string) {
      const { row, blob } = await open(userId, id);
      if (mode === "preview") return filePreviewResponse(blob.stream, row.name, row.sizeBytes, disposition(row.name, false));
      const isVideo = isInlineArtifactMedia(row.mediaType, "video");
      const isVisual = row.operationKey.startsWith(VISUAL_MEDIA_OPERATION_PREFIX);
      const inlineLimit = isVisual && isVideo ? VISUAL_MEDIA_LIMITS.video : ARTIFACT_INLINE_MAX_BYTES;
      const inline = mode === "inline" && row.sizeBytes <= inlineLimit && isInlineArtifactMedia(row.mediaType);
      const ranges = inline && isVisual && (isVideo || isInlineArtifactMedia(row.mediaType, "audio"));
      const requested = ranges && range ? mediaRange(range, row.sizeBytes) : undefined;
      const headers = new Headers({
        ...fileContentSafetyHeaders,
        "content-type": row.mediaType + (isArtifactText(row.mediaType) ? "; charset=utf-8" : ""),
        "content-length": String(row.sizeBytes),
        "content-disposition": disposition(row.name, inline),
        "cache-control": "private, no-store",
        ...(ranges ? { "accept-ranges": "bytes" } : {}),
      });
      if (requested === null) {
        await blob.stream.cancel();
        headers.set("content-range", `bytes */${row.sizeBytes}`);
        headers.set("content-length", "0");
        return new Response(null, { headers, status: 416 });
      }
      if (requested) {
        const { start, end } = requested;
        headers.set("content-range", `bytes ${start}-${end}/${row.sizeBytes}`);
        headers.set("content-length", String(end - start + 1));
        return new Response(rangeStream(blob.stream, start, end), { headers, status: 206 });
      }
      return new Response(blob.stream, { headers });
    },
  };
}
