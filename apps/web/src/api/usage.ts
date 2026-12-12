import { UsageResponseSchema, type UsageQuery } from "@ownbot/contracts";
import { apiJson } from "./client.js";

export async function getUsage({ from, to, groupBy, provider }: UsageQuery, signal?: AbortSignal) {
  const query = new URLSearchParams({ from, to, groupBy });
  if (provider) query.set("provider", provider);
  return UsageResponseSchema.parse(await apiJson<unknown>(`/api/usage?${query.toString()}`, { signal }));
}
