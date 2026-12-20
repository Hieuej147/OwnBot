import { fileUploadTransport } from "./file-upload";
import { ComputerActivitySchema, ComputerPanelStatusSchema, OWNER_UPLOAD_SIZE_HEADER, SCREEN_CAPABILITY_HEADER, OwnerFileListSchema, TerminalSessionSchema, WorkspaceRevisionsSchema, type ComputerMaintenance, type ScreenSession } from "@ownbot/contracts";
import { ApiError, apiFetch, apiJson, getApiClientConfig, resolveUrl } from "./client";
import { isScreenRelayOrigin, screenCapability } from "./sandbox-screen";

const ownerPath = (botId: string) => `/api/bots/${encodeURIComponent(botId)}/sandbox`;
const filePath = (botId: string, params: Record<string, string>) => `${ownerPath(botId)}/files/download?${new URLSearchParams(params)}`;

export async function openTerminal(botId: string, signal: AbortSignal) {
  const raw = await apiJson<unknown>(`${ownerPath(botId)}/terminal`, { method: "POST", signal });
  const url = new URL(TerminalSessionSchema.parse(raw).url);
  if (!["ws:", "wss:"].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      !/^\/screen\/[\w.-]+\/terminal$/.test(url.pathname) ||
      !isScreenRelayOrigin(url.origin.replace(/^ws/, "http"))) throw new Error("Invalid terminal URL");
  return url;
}

export async function listWorkspaceFiles(botId: string, path: string, signal: AbortSignal) {
  const query = new URLSearchParams({ path });
  return OwnerFileListSchema.parse(await apiJson<unknown>(`${ownerPath(botId)}/files?${query}`, { signal }));
}

export function workspaceDownloadHref(botId: string, path: string) {
  return resolveUrl(getApiClientConfig().baseUrl ?? "", filePath(botId, { path }));
}

export const workspacePreviewPath = (botId: string, path: string) => filePath(botId, { path, preview: "1" });

export async function uploadWorkspaceFile(botId: string, path: string, session: ScreenSession, file: File, signal: AbortSignal, progress: (percent: number) => void) {
  const query = new URLSearchParams({ path });
  const response = await apiFetch(`${ownerPath(botId)}/files/upload?${query}`, {
    method: "POST", body: file, signal,
    headers: { [SCREEN_CAPABILITY_HEADER]: screenCapability(session), [OWNER_UPLOAD_SIZE_HEADER]: String(file.size),
      "content-type": "application/octet-stream" },
  }, fileUploadTransport(file, signal, progress));
  if (!response.ok) throw new ApiError("Could not upload the file.", response.status, await response.json().catch(() => undefined));
}

export async function getComputerActivity(botId: string, signal: AbortSignal) {
  return ComputerActivitySchema.parse(await apiJson<unknown>(`${ownerPath(botId)}/activity`, { signal }));
}

export async function listWorkspaceRevisions(botId: string, signal: AbortSignal) {
  return WorkspaceRevisionsSchema.parse(await apiJson<unknown>(`${ownerPath(botId)}/workspace-revisions`, { signal }));
}

export async function postComputerMaintenance(botId: string, operation: ComputerMaintenance) {
  return ComputerPanelStatusSchema.parse(await apiJson<unknown>(`${ownerPath(botId)}/maintenance`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(operation),
  }));
}
