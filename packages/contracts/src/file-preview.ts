import { z } from "zod";
import { ARTIFACT_IMAGE_TYPES, ARTIFACT_INLINE_MAX_BYTES } from "./artifacts.ts";

export const FILE_PREVIEW_TEXT_BYTES = 512 * 1024;
export const FILE_PREVIEW_MEDIA_BYTES = 16 * 1024 * 1024;
export const FILE_PREVIEW_PDF_BYTES = 8 * 1024 * 1024;
export const FILE_PREVIEW_OFFICE_BYTES = 16 * 1024 * 1024;

export const FILE_PREVIEW_MEDIA_TYPES = [
  ...ARTIFACT_IMAGE_TYPES, "audio/mpeg", "audio/wav", "audio/ogg", "audio/mp4", "video/mp4", "application/pdf",
] as const;

export const FILE_PREVIEW_OFFICE_TYPES = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xlsm: "application/vnd.ms-excel.sheet.macroEnabled.12",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
} as const;

export type FilePreviewOfficeType = typeof FILE_PREVIEW_OFFICE_TYPES[keyof typeof FILE_PREVIEW_OFFICE_TYPES];
const officeTypes = Object.values(FILE_PREVIEW_OFFICE_TYPES);

export function isFilePreviewOfficeType(type: string): type is FilePreviewOfficeType {
  return officeTypes.some((entry) => entry === type);
}

const textTypes = ["text/plain", "text/markdown", "text/csv", "text/tab-separated-values"] as const;
export type FilePreviewTextType = typeof textTypes[number];

export function isFilePreviewTextType(type: string): type is FilePreviewTextType {
  return textTypes.some((entry) => entry === type);
}

const byteCount = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(0).max(ARTIFACT_INLINE_MAX_BYTES));

// Metadata sent in the headers of a response with a bounded byte stream.
export const FilePreviewHeadersSchema = z.object({
  type: z.enum([...textTypes, ...FILE_PREVIEW_MEDIA_TYPES, "image/svg+xml", ...officeTypes, "unsupported", "too_large"]),
  sizeBytes: byteCount,
  bodyBytes: byteCount,
}).refine(({ type, sizeBytes, bodyBytes }) => {
  if (type === "unsupported" || type === "too_large") return bodyBytes === 0;
  if (isFilePreviewTextType(type)) return bodyBytes === Math.min(sizeBytes, FILE_PREVIEW_TEXT_BYTES);
  return bodyBytes === sizeBytes && bodyBytes > 0 && bodyBytes <= filePreviewMediaLimit(type);
});

export function filePreviewMediaLimit(type: string): number {
  if (type === "application/pdf") return FILE_PREVIEW_PDF_BYTES;
  if (isFilePreviewOfficeType(type)) return FILE_PREVIEW_OFFICE_BYTES;
  return FILE_PREVIEW_MEDIA_BYTES;
}

export const FILE_PREVIEW_TYPE_HEADER = "x-ownbot-preview-type";
export const FILE_PREVIEW_SIZE_HEADER = "x-ownbot-file-size";
