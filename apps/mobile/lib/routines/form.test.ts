import { defaultPreset } from "@ownbot/client-core";
import { CreateScheduleBodySchema, ScheduleSchema, UpdateScheduleBodySchema, type RunStatus } from "@ownbot/contracts";
import { expect, test } from "vitest";
import { createRoutineBody, fixedTiming, routineForm, routineFormProblem, routinePatch, runsPollMs } from "./form";

const id = "00000000-0000-4000-8000-000000000001";
const cron = (expression: string, timezone = "UTC") => ({ type: "cron" as const, cron: expression, timezone });
const routine = (change: object = {}) => ScheduleSchema.parse({
  id, botId: id, threadId: id, enabled: true, name: "Report", prompt: "Write the report", cron: "0 9 * * *", timezone: "UTC", triggers: [cron("0 9 * * *")],
  modelId: null, thinkingLevel: null, webhookEnabled: false, nextRunAt: null,
  createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", ...change,
});

test("creates a routine that the host accepts", () => {
  const form = { ...routineForm(), name: " Morning ", prompt: "Say hello" };
  expect(routineFormProblem(form)).toBeUndefined();
  const body = createRoutineBody(form, { botId: id });
  expect(CreateScheduleBodySchema.parse(body)).toEqual({ name: "Morning", prompt: "Say hello", modelId: null, thinkingLevel: null, botId: id, crons: ["0 9 * * *"] });
  expect(createRoutineBody({ ...form, timezone: "Asia/Ho_Chi_Minh", notify: false }, { botId: id, channelId: id }))
    .toMatchObject({ timezone: "Asia/Ho_Chi_Minh", notify: false, channelId: id });
});

test("names the first problem before saving", () => {
  const form = { ...routineForm(), name: "Morning", prompt: "Say hello" };
  expect(routineFormProblem({ ...form, name: " " })).toMatch(/name/);
  expect(routineFormProblem({ ...form, schedules: [] })).toMatch(/schedule/);
  expect(routineFormProblem({ ...form, schedules: [], webhook: true })).toBeUndefined();
  expect(routineFormProblem({ ...form, schedules: [{ ...defaultPreset("Interval"), n: NaN }] })).toMatch(/whole number/);
  expect(routineFormProblem({ ...form, schedules: [{ ...defaultPreset("Advanced"), cron: "0 9" }] })).toMatch(/five fields/);
});

test("sends only the changed fields", () => {
  const saved = routine();
  const form = routineForm(saved);
  expect(routinePatch(saved, form, "UTC")).toEqual({});
  expect(routinePatch(saved, { ...form, prompt: "Shorter" }, "UTC")).toEqual({ prompt: "Shorter" });
  const moved = routinePatch(saved, { ...form, schedules: [{ ...form.schedules[0]!, time: "10:30" }] }, "Europe/Paris");
  expect(UpdateScheduleBodySchema.parse(moved)).toEqual({ crons: ["30 10 * * *"], timezone: "UTC" });
});

test("keeps the timing of a one-time reminder and of mixed time zones", () => {
  const once = routine({ triggers: [{ type: "once", runAt: "2026-12-30T09:00:00Z" }], cron: null, timezone: null });
  expect(fixedTiming(once)).toBe("once");
  expect(routineFormProblem(routineForm(once), once)).toBeUndefined();
  expect(routinePatch(once, { ...routineForm(once), name: "Later" }, "UTC")).toEqual({ name: "Later" });
  expect(fixedTiming(routine({ triggers: [cron("0 9 * * *"), cron("0 10 * * *", "Asia/Tokyo")] }))).toBe("zones");
});

test("asks again only while a run is unfinished", () => {
  const page = (...statuses: RunStatus[]) => ({ runs: statuses.map((status) => ({ status })) });
  expect(runsPollMs(undefined)).toBe(false);
  expect(runsPollMs([page()])).toBe(false);
  expect(runsPollMs([page("completed", "failed")])).toBe(false);
  expect(runsPollMs([page("queued", "completed")])).toBe(3_000);
  expect(runsPollMs([page("completed"), page("running")])).toBe(3_000);
});
