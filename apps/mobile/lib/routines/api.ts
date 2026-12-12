import { AccountTimezoneSchema, BotWaitListSchema, RoutineRunListSchema, RoutineRunNowResponseSchema, ScheduleListResponseSchema, ScheduleResponseSchema,
  type CreateScheduleBody, type UpdateScheduleBody } from "@ownbot/contracts";
import { routineProblem } from "@ownbot/client-core";
import type { HostRequest } from "../api/host";
import { hostEmpty, hostJson, HostResponseError, jsonInit } from "../api/json";

const root = "/api/routines";
const path = (id: string) => `${root}/${encodeURIComponent(id)}`;

export async function listRoutines(request: HostRequest, signal: AbortSignal) {
  return (await hostJson(request, root, ScheduleListResponseSchema, { signal })).schedules;
}
export async function createRoutine(request: HostRequest, body: CreateScheduleBody) {
  return (await hostJson(request, root, ScheduleResponseSchema, jsonInit("POST", body))).schedule;
}
export async function updateRoutine(request: HostRequest, id: string, body: UpdateScheduleBody) {
  return (await hostJson(request, path(id), ScheduleResponseSchema, jsonInit("PATCH", body))).schedule;
}
export async function enableRoutine(request: HostRequest, id: string, enabled: boolean) {
  return (await hostJson(request, `${path(id)}/${enabled ? "enable" : "disable"}`, ScheduleResponseSchema, { method: "POST" })).schedule;
}
/** Queues one run now. The routine's schedule does not change, and a paused routine runs too. */
export function runRoutine(request: HostRequest, id: string) {
  return hostJson(request, `${path(id)}/run`, RoutineRunNowResponseSchema, { method: "POST" });
}
export function deleteRoutine(request: HostRequest, id: string) {
  return hostEmpty(request, path(id), { method: "DELETE" });
}
export function listRoutineRuns(request: HostRequest, id: string, cursor: string | undefined, signal: AbortSignal) {
  return hostJson(request, `${path(id)}/runs?limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, RoutineRunListSchema, { signal });
}
/** A routine without its own time zone runs in the account's. */
export async function readAccountTimezone(request: HostRequest, signal: AbortSignal) {
  return (await hostJson(request, "/api/me/timezone", AccountTimezoneSchema, { signal })).timezone;
}
export async function listWaits(request: HostRequest, signal: AbortSignal) {
  return (await hostJson(request, `${root}/waits`, BotWaitListSchema, { signal })).waits;
}
export function cancelWait(request: HostRequest, id: string) {
  return hostEmpty(request, `${root}/waits/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function routineFailure(error: unknown) {
  return error instanceof HostResponseError ? routineProblem(error.code, error.reason) : "Could not reach OwnBot. Check your connection and try again.";
}
