import { FILE_PREVIEW_SIZE_HEADER, FILE_PREVIEW_TYPE_HEADER, FilePreviewHeadersSchema, isFilePreviewTextType } from "@ownbot/contracts";
import { apiFetch } from "./client";

export async function fetchFilePreview(path: string, signal: AbortSignal) {
  const response = await apiFetch(path, { signal, redirect: "error" });
  try {
    if (response.status === 413) return { kind: "too_large", sizeBytes: undefined } as const;
    if (!response.ok) throw new Error("Could not load the file preview");

    const { type, sizeBytes, bodyBytes } = FilePreviewHeadersSchema.parse({
      type: response.headers.get(FILE_PREVIEW_TYPE_HEADER),
      sizeBytes: response.headers.get(FILE_PREVIEW_SIZE_HEADER),
      bodyBytes: response.headers.get("content-length"),
    });
    if (type === "unsupported" || type === "too_large") return { kind: type, sizeBytes } as const;

    const bytes = new Uint8Array(bodyBytes);
    const reader = response.body?.getReader();
    if (reader) {
      let offset = 0;
      try {
        for (let next = await reader.read(); !next.done; next = await reader.read()) {
          bytes.set(next.value, offset);
          offset += next.value.byteLength;
        }
        if (offset !== bodyBytes) throw new Error("Incomplete file preview");
      } finally {
        reader.releaseLock();
      }
    } else if (bodyBytes !== 0) throw new Error("Missing file preview");

    if (isFilePreviewTextType(type)) {
      const partial = bodyBytes < sizeBytes;
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: partial });
      return { kind: "text", type, text, partial, sizeBytes } as const;
    }
    return { kind: "media", type, bytes, sizeBytes } as const;
  } finally {
    await response.body?.cancel().catch(() => {});
  }
}
