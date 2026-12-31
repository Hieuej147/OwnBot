import { ArtifactListSchema, isInlineArtifactMedia } from "@ownbot/contracts";
import { apiFetch, apiJson, getApiClientConfig, resolveUrl } from "./client";

const contentPath = (id: string) => `/api/artifacts/${encodeURIComponent(id)}/content`;

export function artifactContentUrl(id: string, inline = false): string {
  return resolveUrl(getApiClientConfig().baseUrl ?? "", `${contentPath(id)}${inline ? "?inline=1" : ""}`);
}

export const artifactPreviewPath = (id: string) => `${contentPath(id)}?preview=1`;

export async function loadPageMedia(ids: readonly string[], signal: AbortSignal): Promise<Record<string, Blob>> {
  const entries = await Promise.all(ids.map(async (id) => {
    try {
      const response = await apiFetch(contentPath(id), { signal, redirect: "error" });
      if (response.ok && isInlineArtifactMedia(response.headers.get("content-type") ?? "")) {
        return [[id, await response.blob()] as const];
      }
      await response.body?.cancel();
    } catch {
      // A deleted, missing, or temporarily unavailable attachment leaves its original placeholder.
    }
    return [];
  }));
  return Object.fromEntries(entries.flat());
}

/** Bytes of a binary glTF artifact for the 3D viewer, or undefined when it is missing or not a model. */
export async function loadModelArtifact(id: string, signal: AbortSignal): Promise<ArrayBuffer | undefined> {
  const response = await apiFetch(contentPath(id), { signal, redirect: "error" });
  if (response.ok && isInlineArtifactMedia(response.headers.get("content-type") ?? "", "model")) return response.arrayBuffer();
  await response.body?.cancel();
  return undefined;
}

/** One page of the file library, newest first. */
export async function listLibraryFiles(input: { cursor?: string; botId?: string; madeByBots: boolean }) {
  const query = new URLSearchParams({ madeByBots: String(input.madeByBots) });
  if (input.cursor) query.set("cursor", input.cursor);
  if (input.botId) query.set("botId", input.botId);
  return ArtifactListSchema.parse(await apiJson<unknown>(`/api/artifacts?${query}`));
}
