import { isInlineArtifactMedia } from "@ownbot/contracts";
import { apiFetch, getApiClientConfig, resolveUrl } from "./client";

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
