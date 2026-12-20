import { z } from "zod";
import { ARTIFACT_IMAGE_TYPES, ARTIFACT_INLINE_MAX_BYTES } from "./artifacts.ts";

export const FILE_PREVIEW_TEXT_BYTES = 512 * 1024;
export const FILE_PREVIEW_MEDIA_BYTES = 16 * 1024 * 1024;
export const FILE_PREVIEW_PDF_BYTES = 8 * 1024 * 1024;

export const FILE_PREVIEW_MEDIA_TYPES = [
  ...ARTIFACT_IMAGE_TYPES, "audio/mpeg", "audio/wav", "audio/ogg", "audio/mp4", "video/mp4", "application/pdf",
] as const;

const textTypes = ["text/plain", "text/markdown", "text/csv", "text/tab-separated-values"] as const;
export type FilePreviewTextType = typeof textTypes[number];

export function isFilePreviewTextType(type: string): type is FilePreviewTextType {
  return textTypes.some((entry) => entry === type);
}

const byteCount = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(0).max(ARTIFACT_INLINE_MAX_BYTES));

// Metadata sent in the headers of a response with a bounded byte stream.
export const FilePreviewHeadersSchema = z.object({
  type: z.enum([...textTypes, ...FILE_PREVIEW_MEDIA_TYPES, "unsupported", "too_large"]),
  sizeBytes: byteCount,
  bodyBytes: byteCount,
}).refine(({ type, sizeBytes, bodyBytes }) => {
  if (type === "unsupported" || type === "too_large") return bodyBytes === 0;
  if (isFilePreviewTextType(type)) return bodyBytes === Math.min(sizeBytes, FILE_PREVIEW_TEXT_BYTES);
  return bodyBytes === sizeBytes && bodyBytes > 0 &&
    bodyBytes <= (type === "application/pdf" ? FILE_PREVIEW_PDF_BYTES : FILE_PREVIEW_MEDIA_BYTES);
});

export const FILE_PREVIEW_TYPE_HEADER = "x-ownbot-preview-type";
export const FILE_PREVIEW_SIZE_HEADER = "x-ownbot-file-size";
