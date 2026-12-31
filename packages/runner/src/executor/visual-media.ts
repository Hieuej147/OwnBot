import { createHash } from "node:crypto";
import type { ActionGateway, ActionPermit, ActionScope, ArtifactStore } from "@ownbot/adapter-kit";
import {
  FETCH_URL_TOOL, type A2uiMediaResolution, type Attachment, type RunLease, type VisualMediaKind, VISUAL_MEDIA_LIMITS,
  VISUAL_MEDIA_OPERATION_PREFIX, isInlineArtifactMedia, videoEmbedUrl, visualMediaUrl,
} from "@ownbot/contracts";
import { ArtifactError, type Db, RunLeaseLostError, RunStopRequestedError, getHostOwnerId, matchesArtifactSignature } from "@ownbot/db";
import { createArtifactVersion } from "../services/artifacts.ts";

const formats = {
  image: [["image/png", "png"], ["image/jpeg", "jpg"], ["image/gif", "gif"], ["image/webp", "webp"], ["image/avif", "avif"]],
  video: [["video/mp4", "mp4"], ["video/webm", "webm"]],
  audio: [["audio/aac", "aac"], ["audio/mpeg", "mp3"], ["audio/ogg", "ogg"], ["audio/wav", "wav"], ["audio/webm", "weba"], ["audio/mp4", "m4a"]],
  model: [["model/gltf-binary", "glb"]],
} as const satisfies Record<VisualMediaKind, readonly (readonly [Attachment["mediaType"], string])[]>;

function hasMp4Brand(head: Uint8Array) {
  const bytes = Buffer.from(head);
  const brand = /^(?:isom|iso[2-9]|mp4[12]|avc1|hev1|hvc1|dash|cmf[csv]|M4[ABV] |MSNV)$/;
  if (bytes.length < 16 || /^(?:mif1|msf1|hei[cfmsx]|hevx|qt  )$/.test(bytes.toString("latin1", 8, 12))) return false;
  if (brand.test(bytes.toString("latin1", 8, 12))) return true;
  const end = Math.min(bytes.length, bytes.readUInt32BE(0));
  for (let offset = 16; offset + 4 <= end; offset += 4) {
    if (brand.test(bytes.toString("latin1", offset, offset + 4))) return true;
  }
  return false;
}

export function classifyVisualMedia(kind: VisualMediaKind, name: string, head: Uint8Array) {
  const format = formats[kind].find(([type]) =>
    matchesArtifactSignature(type, head) && (!type.endsWith("/mp4") || hasMp4Brand(head)));
  if (!format) throw new ArtifactError("unsupported_type");
  const [mediaType, extension] = format;
  return { mediaType, name: `${name}.${extension}` };
}

/** Serialize downloads to give concurrent UI calls one URL cache and one byte budget. */
export function createVisualMediaResolver({ db, store, scope, gateway, signal, lease, maxBytes, memberMaxBytes, fetch }: {
  db: Db; store: ArtifactStore;
  scope: ActionScope & { threadId: string; runId: string };
  gateway: ActionGateway; signal: AbortSignal; lease?: RunLease;
  maxBytes: number; memberMaxBytes?: number | undefined;
  fetch: (input: { url: string; kind: VisualMediaKind; maxBytes: number }, permit: ActionPermit, signal: AbortSignal,
    save: (stream: ReadableStream<Uint8Array>) => Promise<{ id: string; mediaType: string }>) => Promise<{ id: string; mediaType: string }>;
}) {
  let remaining: number = VISUAL_MEDIA_LIMITS.runBytes;
  const requests = new Map<string, Promise<{ id: string; mediaType: string } | undefined>>();
  let queued: Promise<unknown> = Promise.resolve();
  const { userId, botId, threadId, runId } = scope;
  let owner: Promise<string | undefined> | undefined;

  async function download(url: URL, kind: VisualMediaKind, toolCallId: string) {
    signal.throwIfAborted();
    try {
      const memberLimit = memberMaxBytes === undefined || await (owner ??= getHostOwnerId(db)) === userId ? maxBytes : memberMaxBytes;
      const allowedBytes = Math.min(remaining, VISUAL_MEDIA_LIMITS[kind], maxBytes, memberLimit);
      if (allowedBytes < 1) return;
      const key = createHash("sha256").update(url.href).digest("hex");
      const result = await gateway.govern(scope, {
        tool: FETCH_URL_TOOL, intent: "fetch", toolCallId, target: { host: url.hostname }, args: undefined,
        async execute(_args, permit) {
          gateway.redeem(permit);
          const deadline = AbortSignal.any([signal, AbortSignal.timeout(VISUAL_MEDIA_LIMITS.timeoutMs)]);
          const name = `visual-${key.slice(0, 12)}`;
          return fetch({ url: url.href, kind, maxBytes: allowedBytes }, permit, deadline, async (stream) => {
            async function* countBytes() {
              const reader = stream.getReader();
              const abort = () => { void reader.cancel(deadline.reason).catch(() => {}); };
              deadline.addEventListener("abort", abort, { once: true });
              let size = 0;
              try {
                for (;;) {
                  deadline.throwIfAborted();
                  const { done, value } = await reader.read();
                  deadline.throwIfAborted();
                  if (done) break;
                  size += value.byteLength;
                  remaining = Math.max(0, remaining - value.byteLength);
                  if (size > allowedBytes) throw new ArtifactError("too_large");
                  yield value;
                }
              } finally {
                deadline.removeEventListener("abort", abort);
                await reader.cancel().catch(() => {});
                reader.releaseLock();
              }
            }
            try {
              return await createArtifactVersion(db, store, {
                userId, botId, channelId: null, name, lease, source: { threadId, runId, toolCallId },
                operationKey: VISUAL_MEDIA_OPERATION_PREFIX + runId + ":" + key, signal: deadline,
                bytes: countBytes(), classifyMedia: (head) => classifyVisualMedia(kind, name, head),
              }, allowedBytes);
            } finally {
              if (!stream.locked) await stream.cancel().catch(() => {});
            }
          });
        },
      });
      if (result.status === "completed") return result.result;
    } catch (error) {
      if (error instanceof RunLeaseLostError || error instanceof RunStopRequestedError) throw error;
      signal.throwIfAborted();
    }
  }

  return async function resolve(url: string, kind: VisualMediaKind, toolCallId: string): Promise<A2uiMediaResolution | undefined> {
    const parsed = visualMediaUrl(url);
    if (!parsed || (kind === "video" && videoEmbedUrl(url))) return;
    let pending = requests.get(parsed.href);
    if (!pending) {
      if (requests.size >= VISUAL_MEDIA_LIMITS.runUrls) return;
      pending = queued.then(() => download(parsed, kind, toolCallId));
      requests.set(parsed.href, pending);
      queued = pending.catch(() => {});
    }
    const artifact = await pending;
    if (artifact && isInlineArtifactMedia(artifact.mediaType, kind)) return { url: parsed.href, kind, artifactId: artifact.id };
  };
}
