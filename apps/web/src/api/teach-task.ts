import { TeachingCapabilitiesSchema, TeachingSessionSchema, TeachingStatusSchema, TeachingTestSchema, type SkillProcedure, type ScreenSession } from "@ownbot/contracts";
import { apiJson, apiNoContent } from "./client";
import { screenCapability } from "./sandbox-screen";

const path = (botId: string, id?: string) => `/api/bots/${encodeURIComponent(botId)}/sandbox/teaching${id ? `/${encodeURIComponent(id)}` : ""}`;
const post = (body: object): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export async function getTeaching(botId: string, signal?: AbortSignal) {
  return TeachingStatusSchema.parse(await apiJson<unknown>(path(botId), { signal }));
}

export async function getTeachingCapabilities(botId: string, signal?: AbortSignal) {
  return TeachingCapabilitiesSchema.parse(await apiJson<unknown>(`${path(botId)}/capabilities`, { signal }));
}

export async function startTeaching(botId: string, goal: string, screen: ScreenSession) {
  const capability = screenCapability(screen);
  return TeachingSessionSchema.parse(await apiJson<unknown>(path(botId), post({ goal, capability })));
}

export async function stopTeaching(botId: string, id: string) {
  return TeachingSessionSchema.parse(await apiJson<unknown>(`${path(botId, id)}/stop`, { method: "POST" }));
}

export async function saveTeaching(botId: string, id: string, fields: SkillProcedure) {
  return TeachingSessionSchema.parse(await apiJson<unknown>(`${path(botId, id)}/save`, post(fields)));
}

export async function testTeaching(botId: string, id: string, draft?: SkillProcedure) {
  return TeachingTestSchema.parse(await apiJson<unknown>(`${path(botId, id)}/test`, post(draft ? { draft } : {})));
}

export async function discardTeaching(botId: string, id: string) {
  await apiNoContent(path(botId, id), { method: "DELETE" });
}

export async function sendTeachingProtectedInput(botId: string, id: string, value: string) {
  await apiNoContent(`${path(botId, id)}/protected-input`, { ...post({ value }), cache: "no-store" });
}
