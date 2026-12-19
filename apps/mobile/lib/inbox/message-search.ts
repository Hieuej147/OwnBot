import { SearchResponseSchema, type SearchResult } from "@ownbot/contracts";
import { foregroundRequest, type HostRequest } from "../api/host";
import { hostJson } from "../api/json";

export class SearchConnectionError extends Error {}

async function searchMessages(request: HostRequest, query: string, signal: AbortSignal) {
  const params = new URLSearchParams({ q: query });
  const response = await hostJson(request, `/api/search?${params}`, SearchResponseSchema, { signal });
  return response.results;
}

/** A transport can resolve after cancellation, so guard both result paths. */
export async function loadMessageSearch(request: HostRequest, query: string, signal: AbortSignal,
  complete: (results: SearchResult[]) => void, fail: (error: unknown) => void) {
  try {
    const send = foregroundRequest(request, signal);
    const results = await searchMessages(async (path, init) => {
      try { return await send(path, init); }
      catch { throw new SearchConnectionError("Could not reach OwnBot."); }
    }, query, signal);
    if (!signal.aborted) complete(results);
  } catch (error) {
    if (!signal.aborted) fail(error);
  }
}
