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
    (url, init) => new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const xhr = new XMLHttpRequest();
      const abort = () => xhr.abort();
      xhr.open("PUT", String(url));
      xhr.timeout = 120_000;
      xhr.withCredentials = init?.credentials === "include";
      new Headers(init?.headers).forEach((value, name) => xhr.setRequestHeader(name, value));
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0) progress(Math.round(event.loaded / event.total * 100));
      };
      xhr.onload = () => {
        try { resolve(new Response(xhr.responseText || null, { status: xhr.status })); }
        catch (error) { reject(error); }
      };
      xhr.onerror = xhr.ontimeout = () => reject(new Error("Upload connection failed."));
      xhr.onabort = () => reject(signal.reason ?? new DOMException("Upload cancelled.", "AbortError"));
      xhr.onloadend = () => signal.removeEventListener("abort", abort);
      signal.addEventListener("abort", abort, { once: true });
      xhr.send(file);
    }));
  const body = await response.json().catch(() => undefined);
  if (!response.ok) throw new ApiError("Could not upload file.", response.status, body);
  return AttachmentSchema.parse(body);
}

export function discardChatUpload(botId: string, uploadId: string) {
  return apiNoContent(chatUploadPath(botId, uploadId), { method: "DELETE" });
}
