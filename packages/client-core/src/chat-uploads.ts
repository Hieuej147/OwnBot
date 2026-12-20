import {
  ArtifactNameSchema, artifactMediaTypeForName, CHAT_UPLOAD_NAME_HEADER, type Attachment,
} from "@ownbot/contracts";

export const chatUploadConfigPath = "/api/artifacts/uploads/config?limits=2";

export function chatUploadPath(botId: string, uploadId: string): string {
  return `/api/artifacts/uploads/${encodeURIComponent(botId)}/${encodeURIComponent(uploadId)}`;
}

export function chatUploadHeaders(file: Pick<Attachment, "name" | "mediaType">) {
  return { [CHAT_UPLOAD_NAME_HEADER]: encodeURIComponent(file.name), "content-type": file.mediaType };
}

export function preparedChatAttachments(files: readonly (Omit<Attachment, "artifactId"> & { artifactId?: string })[]): Attachment[] {
  return files.flatMap(({ artifactId, name, mediaType, sizeBytes }) => artifactId ? [{ artifactId, name, mediaType, sizeBytes }] : []);
}

export function omitChatAttachmentMetadata<T extends { metadata?: Record<string, unknown> }>(message: T): T {
  if (!message.metadata || !Object.hasOwn(message.metadata, "attachments")) return message;
  const { attachments, ...metadata } = message.metadata;
  return { ...message, metadata };
}

export function checkChatUpload(name: string, sizeBytes: number, maxBytes: number) {
  if (sizeBytes > maxBytes) return { error: chatUploadError("too_large", maxBytes) } as const;
  if (!ArtifactNameSchema.safeParse(name).success) return { error: chatUploadError("invalid_name", maxBytes) } as const;
  const mediaType = artifactMediaTypeForName(name.normalize("NFC").trim());
  return mediaType ? { file: { name, sizeBytes, mediaType } } as const : { error: chatUploadError("unsupported_type", maxBytes) } as const;
}

export function chatUploadError(code: unknown, maxBytes: number): string {
  switch (code) {
    case "insufficient_space": return "There is insufficient storage space for this file.";
    case "too_large": {
      if (maxBytes === Number.MAX_SAFE_INTEGER) return "The server refused the file size.";
      const limit = maxBytes >= 1024 ** 2 ? `${Number((maxBytes / 1024 ** 2).toFixed(1))} MB`
        : maxBytes >= 1024 ? `${Number((maxBytes / 1024).toFixed(1))} KB` : `${maxBytes} B`;
      return `This file is too large. The limit is ${limit} per file.`;
    }
    case "unsupported_type": return "This file type is unsupported.";
    case "invalid_name": return "This file has an invalid name.";
    case "storage_unavailable": return "File storage is unavailable.";
    case "rate_limit": return "Too many uploads are in progress. Try again.";
    default: return "Could not upload this file. Try again or remove it.";
  }
}

export function chatUploadSendStatus(states: readonly ("pending" | "failed" | "ready")[]): string | undefined {
  if (states.some((state) => state === "failed")) return "Retry or remove failed files before sending.";
  if (states.some((state) => state === "pending")) return "Wait for files to finish uploading.";
}
