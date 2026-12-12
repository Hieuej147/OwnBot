import { apiJson } from "./client.js";

export { SEARCH_QUERY_MAX_LENGTH, type SearchResult } from "@ownbot/contracts";
import { SearchResponseSchema, type SearchResult } from "@ownbot/contracts";

/** Messages of the user's chats, across all bots, newest first. */
export async function searchMessages(query: string, signal?: AbortSignal): Promise<SearchResult[]> {
  const params = new URLSearchParams({ q: query });
  const init = signal ? { signal } : undefined;
  return SearchResponseSchema.parse(await apiJson<unknown>(`/api/search?${params.toString()}`, init))
    .results;
}
