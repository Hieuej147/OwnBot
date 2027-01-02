import { EventType, type BaseEvent } from "@ag-ui/core";
import { A2UI_ACTIVITY, A2UI_CATALOG, A2UI_MAX_BYTES, A2UI_PREVIEW_ACTIVITY, PLAN_ACTIVITY, PROVIDER_RETRY_EVENT } from "@ownbot/contracts";
import type { Thread } from "@ownbot/db";
import { expect, test } from "vitest";
import { createFrameGate } from "./frame-gate.ts";
import { FrameRefusedError } from "./run-errors.ts";

type SurfaceLookup = NonNullable<Parameters<typeof createFrameGate>[0]["getRemoteSurface"]>;

function gate(richUi?: "auto" | "off", maxMessages = 100, getRemoteSurface?: SurfaceLookup, remote = true) {
  const thread = { id: crypto.randomUUID(), botId: crypto.randomUUID() } as Thread;
  return createFrameGate({
    thread, bot: { id: thread.botId, runtimeKind: "agui_remote", runtimeEndpointUrl: "https://agent.example",
      provider: null, instructions: "", modelId: null, thinkingLevel: null, reasoningDisplay: "off", richUi },
    runId: crypto.randomUUID(), remote,
    limits: { maxMessages, maxToolCalls: 100, maxSubagents: 10 },
    resumed: [], remoteAnswers: [], now: Date.now, uuid: () => crypto.randomUUID(), approvalTtlHours: 1, getRemoteSurface,
  });
}

const version = "v0.9";
const surfaceId = "remote-surface";
const component = { id: "root", component: "Text", text: { path: "/text" } };
const model = { version, updateDataModel: { surfaceId, value: { text: "Original" } } };
function snapshot(components: unknown[] = [component], catalogId = A2UI_CATALOG, updates: unknown[] = [model]) {
  return {
    type: EventType.ACTIVITY_SNAPSHOT, activityType: A2UI_ACTIVITY, messageId: "remote-activity",
    content: { a2ui_operations: [
      { version, createSurface: { surfaceId, catalogId } },
      { version, updateComponents: { surfaceId, components } },
      ...updates,
    ] },
  };
}

const initialInput = {
  components: [{ id: "root", component: "Text" as const, text: { path: "/text" } }],
  data: { text: "Original" }, summary: "Interactive content",
};

test("a new run uses the persisted surface and its last committed revision", async () => {
  const frameGate = gate();
  const native = await frameGate.admitRemoteA2ui(snapshot(), true);
  expect(native).toMatchObject({ status: "ready", name: "ui_show",
    args: { components: [component], data: { text: "Original" }, summary: "Interactive content" } });
  if (native.status !== "ready") throw new Error("Expected an admitted snapshot");
  expect(native.callId).not.toBe(surfaceId);
  const receipt = { surfaceId: crypto.randomUUID(), revision: 4 };
  const next = gate("auto", 100, async (id) => id === surfaceId ? { receipt, input: initialInput } : undefined);
  native.committed();
  expect(await next.admitRemoteA2ui(snapshot(), true)).toEqual({ status: "unchanged" });
  const updated = snapshot([component], A2UI_CATALOG, [
    model, { version, updateDataModel: { surfaceId, path: "/text", value: "Revised" } },
  ]);
  expect(await next.admitRemoteA2ui(updated, true)).toMatchObject({
    status: "ready", name: "ui_update",
    args: { surfaceId: receipt.surfaceId, expectedRevision: 4, input: { data: { text: "Revised" } } },
  });
  expect(await gate("auto", 100, async () => "closed").admitRemoteA2ui(updated, true))
    .toEqual({ status: "dropped", reason: "surface_closed" });
});

test("a display-only native snapshot can omit the data model", async () => {
  const frame = snapshot([{ ...component, text: "Static" }], A2UI_CATALOG, []);
  expect(await gate().admitRemoteA2ui(frame, true)).toMatchObject({ status: "ready", args: { data: {} } });
});

test("admits native themes and catalog overlay references", async () => {
  const theme = { primaryColor: "#336699" };
  const frame = snapshot([
    { id: "root", component: "Modal", trigger: "open", content: "details" },
    { id: "open", component: "Text", text: "Open" },
    { id: "details", component: "Text", text: "Details", color: "#225588" },
  ], A2UI_CATALOG, []);
  frame.content.a2ui_operations[0] = { version, createSurface: { surfaceId, catalogId: A2UI_CATALOG, theme } };
  expect(await gate().admitRemoteA2ui(frame, true)).toMatchObject({
    status: "ready", name: "ui_show", args: { theme, components: expect.arrayContaining([{ id: "root", component: "Modal", trigger: "open", content: "details" }]) },
  });
});

test("assembles A2A append patches after a create-only baseline", async () => {
  const receipt = { surfaceId: crypto.randomUUID(), revision: 1 };
  let persisted = false;
  const frameGate = gate("auto", 100, async () => persisted ? { receipt, input: initialInput } : undefined);
  const baseline = { type: EventType.ACTIVITY_SNAPSHOT, activityType: A2UI_ACTIVITY,
    messageId: surfaceId, replace: false, content: { operations: [] } };
  const [create, components, data] = snapshot().content.a2ui_operations;
  const append = (...values: unknown[]) => ({ type: EventType.ACTIVITY_DELTA, activityType: A2UI_ACTIVITY,
    messageId: surfaceId, patch: values.map((value) => ({ op: "add", path: "/operations/-", value })) });
  expect(await frameGate.admitRemoteA2ui(append(create), true)).toEqual({ status: "dropped", reason: "missing_baseline" });
  expect(await frameGate.admitRemoteA2ui(baseline, true)).toEqual({ status: "unchanged" });
  expect(await frameGate.admitRemoteA2ui(append(create, components), true)).toEqual({ status: "unchanged" });
  const ready = await frameGate.admitRemoteA2ui(append(data), true);
  expect(ready).toMatchObject({ status: "ready", name: "ui_show", args: { data: { text: "Original" } } });
  if (ready.status !== "ready") throw new Error("Expected an admitted surface");
  ready.committed();
  persisted = true;
  expect(await frameGate.admitRemoteA2ui(baseline, true)).toEqual({ status: "unchanged" });
  expect(await frameGate.admitRemoteA2ui(append(
    { version, updateDataModel: { surfaceId, path: "/text", value: "Must not be applied" } },
    { version, updateDataModel: { surfaceId: "foreign", value: {} } },
  ), true)).toEqual({ status: "dropped", reason: "invalid_patch" });
  expect(await frameGate.admitRemoteA2ui(append(
    { version, updateDataModel: { surfaceId, path: "/text", value: "Original" } },
  ), true)).toEqual({ status: "unchanged" });
  expect(await frameGate.admitRemoteA2ui(append(
    { version, updateDataModel: { surfaceId, path: "/text", value: "Updated" } },
  ), true)).toMatchObject({ status: "ready", name: "ui_update",
    args: { surfaceId: receipt.surfaceId, expectedRevision: 1, input: { data: { text: "Updated" } } } });
});

test.each([
  ["malformed content", { ...snapshot(), content: null }, "invalid_snapshot"],
  ["a forged stored revision", { ...snapshot(), content: { ...snapshot().content, revision: 2 } }, "invalid_snapshot"],
  ["an unsupported component", snapshot([{ id: "root", component: "UnsupportedComponent" }]), "invalid_surface"],
  ["a foreign operation target", snapshot([component], A2UI_CATALOG, [
    { ...model, updateDataModel: { ...model.updateDataModel, surfaceId: "other" } },
  ]), "invalid_snapshot"],
  ["an unsafe data pointer", snapshot([component], A2UI_CATALOG, [
    model, { version, updateDataModel: { surfaceId, path: "/__proto__/text", value: "Revised" } },
  ]), "invalid_surface"],
  ["an activity patch without a baseline", { ...snapshot(), type: EventType.ACTIVITY_DELTA, patch: [] }, "missing_baseline"],
  ["a wrong catalog", snapshot([component], "urn:remote:catalog"), "unsupported_catalog"],
  ["a snapshot over 256 KiB", snapshot([component], A2UI_CATALOG, [
    { ...model, updateDataModel: { ...model.updateDataModel, value: { text: "a".repeat(A2UI_MAX_BYTES) } } },
  ]), "too_large"],
  ["more than 300 components", snapshot([component,
    ...Array.from({ length: 300 }, (_, i) => ({ ...component, id: `text-${i}` })),
  ]), "invalid_surface"],
  ["more than 12 levels", snapshot([
    ...Array.from({ length: 12 }, (_, i) => ({ id: i === 0 ? "root" : String(i), component: "Card", child: String(i + 1) })),
    { ...component, id: "12" },
  ]), "invalid_surface"],
] as const)("drops %s without passing its content to the tools", async (_label, frame, reason) => {
  expect(await gate().admitRemoteA2ui(frame, true)).toEqual({ status: "dropped", reason });
});

test("drops a snapshot with rich UI disabled or without space for its tool messages", async () => {
  expect(await gate("off").admitRemoteA2ui(snapshot(), true)).toEqual({ status: "dropped", reason: "rich_ui_unavailable" });
  expect(await gate().admitRemoteA2ui(snapshot(), false)).toEqual({ status: "dropped", reason: "rich_ui_unavailable" });
  expect(await gate("auto", 1).admitRemoteA2ui(snapshot(), true)).toEqual({ status: "dropped", reason: "run_limit" });
});

test("drops excessive JSON nesting without throwing", async () => {
  const value = JSON.parse("[".repeat(12_000) + "0" + "]".repeat(12_000));
  const frame = snapshot([component], A2UI_CATALOG, [{ ...model, updateDataModel: { surfaceId, value } }]);
  expect(await gate().admitRemoteA2ui(frame, true)).toEqual({ status: "dropped", reason: "invalid_snapshot" });
});

test.each([EventType.ACTIVITY_SNAPSHOT, EventType.ACTIVITY_DELTA])("a remote %s cannot use the generic activity path", (type) => {
  const frameGate = gate();
  const foreign = crypto.randomUUID();
  frameGate.activities.set(foreign, { toolCallId: crypto.randomUUID(), open: true });
  for (const activityType of [A2UI_ACTIVITY, A2UI_PREVIEW_ACTIVITY]) {
    expect(() => frameGate.admit({ type, activityType, messageId: foreign, replace: true, content: {}, patch: [] } as BaseEvent))
      .toThrow(FrameRefusedError);
  }
});

test("a whole, valid plan snapshot passes; a plan delta or a malformed plan is refused", () => {
  const frameGate = gate();
  const plan = { type: EventType.ACTIVITY_SNAPSHOT, activityType: PLAN_ACTIVITY, messageId: "plan-1", replace: true, content: { steps: [{ title: "Ship", status: "in_progress" }] } } as BaseEvent;
  expect(frameGate.admit(plan)).toEqual(plan);
  expect(frameGate.admit({ ...plan, content: { steps: [{ title: "Ship", status: "completed" }] } } as BaseEvent)).toMatchObject({ messageId: "plan-1" });
  for (const refused of [
    { type: EventType.ACTIVITY_DELTA, activityType: PLAN_ACTIVITY, messageId: "plan-1", patch: [{ op: "replace", path: "/steps/0/status", value: "completed" }] },
    { ...plan, content: { steps: [] } },
    { ...plan, content: { steps: [{ title: "Ship", status: "blocked" }] } },
    { ...plan, content: { steps: [{ title: "Ship", status: "pending" }], script: "x" } },
  ]) expect(() => frameGate.admit(refused as BaseEvent)).toThrow(FrameRefusedError);
});

test("only local retry notices with a valid counter payload reach the event log", () => {
  const retry = { type: EventType.CUSTOM, name: PROVIDER_RETRY_EVENT, value: { attempt: 2, privateDetail: "Provider detail" } } as const;
  expect(gate().admit(retry)).toBeNull();
  const cli = gate(undefined, 100, undefined, false);
  expect(cli.admit(retry)).toEqual({ ...retry, value: { attempt: 2 } });
  expect(cli.admit({ ...retry, value: { attempt: "2" } })).toBeNull();
});
