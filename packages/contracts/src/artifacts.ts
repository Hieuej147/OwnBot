import { z } from "zod";

export const ATTACH_FILES_TOOL = "attach_files";
export const ATTACHMENTS_MAX_COUNT = 10;
export const MESSAGE_ATTACHMENTS_EVENT = "ownbot.message.attachments";
export const ARTIFACT_MAX_BYTES = 25 * 1024 * 1024;
export const ARTIFACT_TRANSFER_TIMEOUT_MS = 120_000;
export const ARTIFACT_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
const INLINE_ARTIFACT_MEDIA_TYPES = [
  ...ARTIFACT_IMAGE_TYPES, "audio/mpeg", "audio/wav", "audio/ogg", "audio/mp4", "video/mp4",
] as const;
export const ARTIFACT_MEDIA_TYPES = [
  ...INLINE_ARTIFACT_MEDIA_TYPES,
  "application/pdf", "text/plain", "text/markdown", "text/csv", "text/html", "application/json",
  "application/zip", "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
] as const;

export function isArtifactImage(mediaType: string): boolean {
  return ARTIFACT_IMAGE_TYPES.some((type) => type === mediaType);
}

export function isInlineArtifactMedia(mediaType: string, kind?: "image" | "video" | "audio"): boolean {
  return (kind === undefined || mediaType.startsWith(`${kind}/`)) && INLINE_ARTIFACT_MEDIA_TYPES.some((type) => type === mediaType);
}

const fileFields = {
  name: z.string().min(1).max(510).refine((name) => [...name].length <= 255 && name !== "." && name !== ".." && !/[\p{Cc}/\\]/u.test(name)),
  mediaType: z.enum(ARTIFACT_MEDIA_TYPES),
  sizeBytes: z.number().int().min(0).max(ARTIFACT_MAX_BYTES),
};

export const AttachmentSchema = z.object({ artifactId: z.string().uuid(), ...fileFields }).strict();
export const AttachmentsSchema = z.array(AttachmentSchema).max(ATTACHMENTS_MAX_COUNT);
export type Attachment = z.infer<typeof AttachmentSchema>;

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
