import { apiFetch } from "./client.js";

export type ExportFormat = "json" | "md";

export interface ThreadExport {
  filename: string;
  blob: Blob;
}

/** The name the server suggests in Content-Disposition, reduced to a bare file name. */
export function exportFilename(contentDisposition: string | null, format: ExportFormat): string {
  const suggested = /filename="([^"]*)"/.exec(contentDisposition ?? "")?.[1] ?? "";
  // The name is only a suggestion for the download: keep no directory part of it.
  const name = suggested.split(/[\\/]/).pop()?.trim();
  return name ? name : `thread-export.${format}`;
}

/** The transcript of a thread as a file the browser can save. */
export async function fetchThreadExport(
  threadId: string,
  format: ExportFormat,
): Promise<ThreadExport> {
  const path = `/api/threads/${threadId}/export?format=${format}`;
  const response = await apiFetch(path);
  if (!response.ok) throw new Error(`GET ${path} failed: ${response.status}`);
  return {
    filename: exportFilename(response.headers.get("content-disposition"), format),
    blob: await response.blob(),
  };
}
