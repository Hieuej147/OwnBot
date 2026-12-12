import type { ArtifactStore } from "@ownbot/adapter-kit";
import { ArtifactSummarySchema, HTML_PAGE_OPERATION_PREFIX, HTML_RENDER_MAX_BYTES, isInlineArtifactMedia } from "@ownbot/contracts";
import { ArtifactError, type Db, getArtifact, isArtifactText } from "@ownbot/db";
import { logEvent } from "@ownbot/runner/logging/logger.ts";
import { fileContentSafetyHeaders, filePreviewResponse } from "./file-preview.ts";

function disposition(name: string, inline: boolean): string {
  const fallback = name.normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^\x20-\x7e]|["\\/]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${inline ? "inline" : "attachment"}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

export function createArtifactService(db: Db, store?: ArtifactStore) {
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
