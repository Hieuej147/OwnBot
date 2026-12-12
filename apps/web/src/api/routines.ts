import { AccountTimezoneSchema, BotWaitListSchema, RoutineRunListSchema, RoutineRunNowResponseSchema, ScheduleListResponseSchema, ScheduleResponseSchema, ScheduleFireListSchema, BotHookSetupSchema, BotIntegrationListSchema, type CreateScheduleBody, type UpdateScheduleBody } from "@ownbot/contracts";
import { apiJson, apiNoContent, getApiClientConfig, resolveUrl } from "./client";

const path = (id: string) => `/api/routines/${encodeURIComponent(id)}`;
const json = (method: string, body: object): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
export const routineKey = ["routines"] as const;
export async function listRoutines() { return ScheduleListResponseSchema.parse(await apiJson<unknown>("/api/routines")).schedules; }
export async function createRoutine(body: CreateScheduleBody) { return ScheduleResponseSchema.parse(await apiJson<unknown>("/api/routines", json("POST", body))).schedule; }
export async function updateRoutine(id: string, body: UpdateScheduleBody) { return ScheduleResponseSchema.parse(await apiJson<unknown>(path(id), json("PATCH", body))).schedule; }
export async function toggleRoutine(id: string, enabled: boolean) { return ScheduleResponseSchema.parse(await apiJson<unknown>(`${path(id)}/${enabled ? "enable" : "disable"}`, { method: "POST" })).schedule; }
/** Queues one run of the routine now (rakazo testRun); its schedule is unchanged. */
export async function runRoutineNow(id: string) { return RoutineRunNowResponseSchema.parse(await apiJson<unknown>(`${path(id)}/run`, { method: "POST" })); }
export async function deleteRoutine(id: string) { await apiNoContent(path(id), { method: "DELETE" }); }
export async function listFires(id: string, cursor?: string, limit = 20) { return ScheduleFireListSchema.parse(await apiJson<unknown>(`${path(id)}/fires?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`)); }
/** Mutation only: never put the once-returned secret in a query cache. */
export async function configureHook(botId: string, provider: "webhook" | "github", rotate: boolean) { return BotHookSetupSchema.parse(await apiJson<unknown>(`/api/bots/${encodeURIComponent(botId)}/integrations/${provider}/${rotate ? "rotate" : "setup"}`, { method: "POST" })); }
export async function listHookIntegrations(botId: string) { return BotIntegrationListSchema.parse(await apiJson<unknown>(`/api/bots/${encodeURIComponent(botId)}/integrations`)).integrations; }
export async function revokeHook(botId: string, provider: "webhook" | "github") { await apiNoContent(`/api/bots/${encodeURIComponent(botId)}/integrations/${provider}`, { method: "DELETE" }); }
export function hookUrl(botId: string, provider: "webhook" | "github") { return new URL(resolveUrl(getApiClientConfig().baseUrl ?? "", `/api/bots/${encodeURIComponent(botId)}/${provider}`), getApiClientConfig().origin).href; }
/** Each run of the routine, newest first (rakazo run history): outcome, delay, reply or "No reply". */
export async function listRoutineRuns(id: string, cursor?: string, limit = 20) { return RoutineRunListSchema.parse(await apiJson<unknown>(`${path(id)}/runs?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`)); }
/** The account's time zone: a routine without its own takes it. */
export async function getAccountTimezone() { return AccountTimezoneSchema.parse(await apiJson<unknown>("/api/me/timezone")).timezone; }
export async function adoptAccountTimezone(timezone: string) { return AccountTimezoneSchema.parse(await apiJson<unknown>("/api/me/timezone/adopt", json("POST", { timezone }))).timezone; }
export async function setAccountTimezone(timezone: string) { return AccountTimezoneSchema.parse(await apiJson<unknown>("/api/me/timezone", json("PUT", { timezone }))).timezone; }
export async function listWaits() { return BotWaitListSchema.parse(await apiJson<unknown>("/api/routines/waits")).waits; }
/** The person cancels a bot's open wait. */
export async function cancelWait(id: string) { await apiNoContent(`/api/routines/waits/${encodeURIComponent(id)}`, { method: "DELETE" }); }
