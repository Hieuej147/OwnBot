import type { ArtifactStore } from "@ownbot/adapter-kit";
import { ArtifactMediaTypeSchema, ArtifactNameSchema, ArtifactSummarySchema, AttachmentSchema, ChatUploadConfigSchema, HTML_PAGE_OPERATION_PREFIX, HTML_RENDER_MAX_BYTES, isInlineArtifactMedia } from "@ownbot/contracts";
import { ArtifactError, type Db, artifactNameAndType, attachmentFromArtifact, chatUploadOperationKey, getAccessibleBot, getArtifact, isArtifactText, removePendingChatUpload } from "@ownbot/db";
import { createArtifactVersion } from "@ownbot/runner/services/artifacts.ts";
import { logEvent } from "@ownbot/runner/logging/logger.ts";
import { fileContentSafetyHeaders, filePreviewResponse } from "./file-preview.ts";

function disposition(name: string, inline: boolean): string {
  const fallback = name.normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^\x20-\x7e]|["\\/]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${inline ? "inline" : "attachment"}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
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

export function createArtifactService(db: Db, store?: ArtifactStore, maxBytes = 0) {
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
    uploadConfig() {
      return ChatUploadConfigSchema.parse({ maxBytes: store ? maxBytes : 0 });
    },
    async upload(userId: string, botId: string, uploadId: string, request: {
      encodedName?: string; contentType?: string; contentLength?: string; body: ReadableStream<Uint8Array> | null; signal: AbortSignal;
    }) {
      await uploadBot(userId, botId);
      if (!store || maxBytes <= 0) throw new ArtifactError("storage_unavailable");
      let decoded: string;
      try { decoded = decodeURIComponent(request.encodedName ?? ""); } catch { throw new ArtifactError("invalid_name"); }
      const name = ArtifactNameSchema.safeParse(decoded);
      if (!name.success) throw new ArtifactError("invalid_name");
      const mediaType = ArtifactMediaTypeSchema.safeParse(request.contentType);
      if (!mediaType.success || artifactNameAndType(name.data).mediaType !== mediaType.data) throw new ArtifactError("unsupported_type");
      if (request.contentLength !== undefined) {
        if (!/^\d+$/.test(request.contentLength)) throw new ChatUploadError("invalid_body");
        if (Number(request.contentLength) > maxBytes) throw new ArtifactError("too_large");
      }
      const count = uploads.get(userId) ?? 0;
      if (count >= MAX_UPLOADS_IN_FLIGHT) throw new ChatUploadError("rate_limit");
      uploads.set(userId, count + 1);
      const id = crypto.randomUUID();
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(120_000)]);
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
          id, userId, botId, channelId: null, name: name.data, operationKey,
          bytes: uploadBytes(request.body, signal), signal,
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
      const { id: artifactId, familyId, version, name, mediaType, sizeBytes, sha256, botId, channelId, sourceThreadId, sourceRunId, createdAt } = row;
      return ArtifactSummarySchema.parse({
        id: artifactId, familyId, version, name, mediaType, sizeBytes, sha256, botId, channelId,
        source: sourceThreadId && sourceRunId ? { threadId: sourceThreadId, runId: sourceRunId } : null,
        createdAt: createdAt.toISOString(),
      });
    },
    async content(userId: string, id: string, mode: "download" | "inline" | "preview") {
      const { row, blob } = await open(userId, id);
      if (mode === "preview") return filePreviewResponse(blob.stream, row.name, row.sizeBytes, disposition(row.name, false));
      return new Response(blob.stream, {
        headers: {
          ...fileContentSafetyHeaders,
          "content-type": row.mediaType + (isArtifactText(row.mediaType) ? "; charset=utf-8" : ""),
          "content-length": String(row.sizeBytes),
          "content-disposition": disposition(row.name, mode === "inline" && isInlineArtifactMedia(row.mediaType)),
          "cache-control": "private, no-store",
        },
      });
    },
  };
}
