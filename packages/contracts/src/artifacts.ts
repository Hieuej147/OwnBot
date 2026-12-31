import { z } from "zod";

export const ATTACH_FILES_TOOL = "attach_files";
export const ATTACHMENTS_MAX_COUNT = 10;
export const MESSAGE_ATTACHMENTS_EVENT = "ownbot.message.attachments";
export const DEFAULT_MEMBER_FILE_MAX_BYTES = 25 * 1024 * 1024;
/** Startup headroom for attachment decode and copies, shared by the worker and its claim ledger. */
export const RUN_STARTUP_MEMORY_RESERVE_BYTES = DEFAULT_MEMBER_FILE_MAX_BYTES * 4;
export const ARTIFACT_INLINE_MAX_BYTES = 25 * 1024 * 1024;
export const ARTIFACT_MAX_BYTES = Number.MAX_SAFE_INTEGER;
export const DEFAULT_FILE_FREE_SPACE_RESERVE_BYTES = 5 * 1024 ** 3;

/** Operator settings expressed in bytes. Zero disables an optional limit. */
export function fileByteSetting(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === "") return fallback;
  const bytes = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(bytes)) throw new Error(`${name} must be a nonnegative safe integer`);
  return bytes;
}
export const ARTIFACT_TRANSFER_TIMEOUT_MS = 120_000;

/** A file transfer times out after a period without progress. */
export function fileTransferIdle(parent: AbortSignal, timeoutMs = ARTIFACT_TRANSFER_TIMEOUT_MS) {
  const idle = new AbortController();
  const signal = AbortSignal.any([parent, idle.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const close = () => { clearTimeout(timer); signal.removeEventListener("abort", close); };
  const progress = () => {
    clearTimeout(timer);
    if (!signal.aborted) timer = setTimeout(() => idle.abort(new DOMException("File transfer stalled.", "TimeoutError")), timeoutMs);
  };
  signal.addEventListener("abort", close, { once: true });
  progress();
  return { signal, progress, close };
}
export const ARTIFACT_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"] as const;
const INLINE_ARTIFACT_MEDIA_TYPES = [
  ...ARTIFACT_IMAGE_TYPES, "audio/mpeg", "audio/wav", "audio/ogg", "audio/mp4", "audio/aac", "audio/webm", "video/mp4", "video/webm",
  "model/gltf-binary",
] as const;
export const ARTIFACT_MEDIA_TYPES = [
  ...INLINE_ARTIFACT_MEDIA_TYPES,
  "application/octet-stream", "application/pdf", "text/plain", "text/markdown", "text/csv", "text/html", "application/json",
  "application/zip", "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
] as const;

export function isArtifactImage(mediaType: string): boolean {
  return ARTIFACT_IMAGE_TYPES.some((type) => type === mediaType);
}

export function isInlineArtifactMedia(mediaType: string, kind?: "image" | "video" | "audio" | "model"): boolean {
  return (kind === undefined || mediaType.startsWith(`${kind}/`)) && INLINE_ARTIFACT_MEDIA_TYPES.some((type) => type === mediaType);
}

export const ArtifactNameSchema = z.string().min(1).max(510).refine((name) =>
  [...name].length <= 255 && Boolean(name.trim()) && name.trim() !== "." && name.trim() !== ".." && !/[\p{Cc}/\\]/u.test(name));
export const ArtifactMediaTypeSchema = z.enum(ARTIFACT_MEDIA_TYPES);

const fileFields = {
  name: ArtifactNameSchema,
  mediaType: ArtifactMediaTypeSchema,
  sizeBytes: z.number().int().min(0).max(ARTIFACT_MAX_BYTES),
};

export const AttachmentSchema = z.object({ artifactId: z.string().uuid(), ...fileFields }).strict();
export const AttachmentsSchema = z.array(AttachmentSchema).max(ATTACHMENTS_MAX_COUNT);
export type Attachment = z.infer<typeof AttachmentSchema>;

const MIME_BY_EXTENSION: Readonly<Record<string, Attachment["mediaType"]>> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", avif: "image/avif",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", mp4: "video/mp4",
  aac: "audio/aac", weba: "audio/webm", webm: "video/webm", glb: "model/gltf-binary",
  pdf: "application/pdf", txt: "text/plain", md: "text/markdown", markdown: "text/markdown", csv: "text/csv",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  html: "text/html", htm: "text/html", json: "application/json", zip: "application/zip",
  py: "text/plain", ts: "text/plain", js: "text/plain", sh: "text/plain", sql: "text/plain",
  svg: "text/plain", tsv: "text/plain",
  yaml: "text/plain", yml: "text/plain", xml: "text/plain", log: "text/plain", toml: "text/plain", ini: "text/plain",
};
export const ARTIFACT_FILE_EXTENSIONS = Object.keys(MIME_BY_EXTENSION).map((extension) => `.${extension}`);

export function artifactMediaTypeForName(name: string): Attachment["mediaType"] | undefined {
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  return extension && Object.hasOwn(MIME_BY_EXTENSION, extension) ? MIME_BY_EXTENSION[extension] : undefined;
}

export const ChatArtifactIdsSchema = z.array(z.string().uuid().transform((id) => id.toLowerCase()))
  .max(ATTACHMENTS_MAX_COUNT).refine((ids) => new Set(ids).size === ids.length);
export const ChatUploadConfigSchema = z.object({ maxBytes: z.number().int().min(0).max(ARTIFACT_MAX_BYTES) }).strict();
export const CHAT_UPLOAD_NAME_HEADER = "x-ownbot-file-name";
export const CHAT_UPLOAD_OPERATION_PREFIX = "chat-upload:";

export const ArtifactSummarySchema = z.object({
  id: z.string().uuid(),
  familyId: z.string().uuid(),
  version: z.number().int().positive(),
  ...fileFields,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  botId: z.string().uuid().nullable(),
  channelId: z.string().uuid().nullable(),
  source: z.object({ threadId: z.string().uuid(), runId: z.string().uuid() }).nullable(),
  createdAt: z.string().datetime(),
}).strict();

/** One page of the file library: the newest version of each file, newest first. */
export const ArtifactListQuerySchema = z.object({
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(60),
  botId: z.string().uuid().optional(),
  /** Leaves out the files people attached themselves. */
  madeByBots: z.enum(["true", "false"]).transform((value) => value === "true").default("false"),
}).strict();
export type ArtifactListQuery = z.infer<typeof ArtifactListQuerySchema>;

export const LibraryFileSchema = ArtifactSummarySchema.extend({
  versionCount: z.number().int().positive(),
  /** A person attached it in a chat; otherwise a bot made it. */
  uploaded: z.boolean(),
}).strict();
export type LibraryFile = z.infer<typeof LibraryFileSchema>;

export const ArtifactListSchema = z.object({
  files: z.array(LibraryFileSchema),
  /** The id to pass as `cursor` for the next page; null on the last page. */
  nextCursor: z.string().uuid().nullable(),
}).strict();
export type ArtifactList = z.infer<typeof ArtifactListSchema>;
