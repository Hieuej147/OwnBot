import { fileUploadTransport } from "./file-upload";
import { AttachmentSchema, ChatUploadConfigSchema, type Attachment } from "@ownbot/contracts";
import { chatUploadConfigPath, chatUploadHeaders, chatUploadPath } from "@ownbot/client-core";
import { ApiError, apiFetch, apiJson, apiNoContent } from "./client";

export async function getChatUploadConfig(signal: AbortSignal) {
  return ChatUploadConfigSchema.parse(await apiJson<unknown>(chatUploadConfigPath, { signal }));
}

export async function uploadChatFile(botId: string, uploadId: string, file: File, mediaType: Attachment["mediaType"],
  signal: AbortSignal, progress: (percent: number) => void) {
  const path = chatUploadPath(botId, uploadId);
  const response = await apiFetch(path, { method: "PUT", headers: chatUploadHeaders({ name: file.name, mediaType }), body: file, signal },
    fileUploadTransport(file, signal, progress));
  const body = await response.json().catch(() => undefined);
  if (!response.ok) throw new ApiError("Could not upload file.", response.status, body);
  return AttachmentSchema.parse(body);
}

export function discardChatUpload(botId: string, uploadId: string) {
  return apiNoContent(chatUploadPath(botId, uploadId), { method: "DELETE" });
}
