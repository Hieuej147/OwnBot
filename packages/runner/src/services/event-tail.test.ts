import { EventType, type BaseEvent } from "@ag-ui/core";
import { A2UI_ACTIVITY, A2UI_CATALOG, readRichUiPreview, type RichUiPreview } from "@ownbot/contracts";
import { type DatabaseHandle, type Db, getRunForThreadUser, loadEventTailSnapshot, loadThreadEventsAfter, notifyRunPreview } from "@ownbot/db";
import { expect, test, vi } from "vitest";
import { sseResponse } from "../agui/encoder.ts";
import { createEventTail } from "./event-tail.ts";
import { createRunPreviewPublisher } from "./run-preview-notifications.ts";

vi.mock("@ownbot/db", () => ({
  ACTOR_REVOKED_CHANNEL: "ownbot_actor_revoked",
  loadEventTailSnapshot: vi.fn(async () => ({})),
  loadThreadEventsAfter: vi.fn(),
  getRunForThreadUser: vi.fn(async () => ({ status: "running" })),
  runStartSeq: async () => 1,
  notifyRunPreview: vi.fn(),
}));

test("concurrent disconnects share a single subscription close", async () => {
  let finishClose!: () => void;
  const pendingClose = new Promise<void>((resolve) => { finishClose = resolve; });
  const unlisten = vi.fn(() => pendingClose);
  const tail = await createEventTail({
    db: {} as Db, userId: "user", threadId: "thread", runId: "run",
    listen: async () => ({ unlisten }),
  });

  const first = tail.return!();
  const second = tail.return!();
  finishClose();
  await expect(Promise.all([first, second])).resolves.toEqual([
    { done: true, value: undefined }, { done: true, value: undefined },
  ]);
  expect(unlisten).toHaveBeenCalledOnce();
});

test("an applied cursor on a named run starts at the next event", async () => {
  const load = vi.mocked(loadThreadEventsAfter);
  const terminal = { type: EventType.RUN_FINISHED, threadId: "thread", runId: "run" };
  load.mockResolvedValueOnce([{ seq: 20, runId: "run", type: terminal.type, payload: terminal }] as Awaited<ReturnType<typeof loadThreadEventsAfter>>);
  const tail = await createEventTail({ db: {} as Db, userId: "user", threadId: "thread", runId: "run", after: 19, resumeFromCursor: true });
  try {
    expect((await tail.next()).value).toEqual(terminal);
    expect(load).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ afterSeq: 19 }));
    expect((await tail.next()).done).toBe(true);
  } finally {
    await tail.return?.();
  }
});

test("the tail discards a batch fetched across revocation even without a notification", async () => {
  let received!: () => void;
  let release!: () => void;
  const fetching = new Promise<void>((resolve) => { received = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const scope = { userId: "user", threadId: "thread", runId: "run" };
  let authorized = true;
  vi.mocked(loadThreadEventsAfter).mockImplementationOnce(async () => {
    received();
    await blocked;
    return [{ seq: 1, runId: scope.runId, type: EventType.RUN_STARTED,
      payload: { type: EventType.RUN_STARTED, ...scope } }] as Awaited<ReturnType<typeof loadThreadEventsAfter>>;
  });
  const tail = await createEventTail({ db: {} as Db, ...scope, authorize: async () => authorized });
  const frame = tail.next();
  await fetching;
  authorized = false;
  release();
  expect(await frame).toEqual({ done: true, value: undefined });
});

test("revocation between SSE reads suppresses the remaining frames in the fetched batch", async () => {
  const scope = { userId: "user", threadId: "thread", runId: "run" };
  let authorized = true;
  vi.mocked(loadThreadEventsAfter).mockResolvedValueOnce([EventType.RUN_STARTED, EventType.RUN_FINISHED].map((type, index) => ({
    seq: index + 1, runId: scope.runId, type, payload: { type, ...scope },
  })) as Awaited<ReturnType<typeof loadThreadEventsAfter>>);
  const tail = await createEventTail({ db: {} as Db, ...scope, authorize: async () => authorized });
  const reader = sseResponse(tail).body!.getReader();
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(EventType.RUN_STARTED);
    authorized = false;
    expect(await reader.read()).toEqual({ done: true, value: undefined });
  } finally {
    await reader.cancel();
  }
});

test("the tail checks access once after each read and once between frames, not twice around each read", async () => {
  const scope = { userId: "user", threadId: "thread", runId: "run" };
  vi.mocked(loadThreadEventsAfter).mockResolvedValueOnce([EventType.RUN_STARTED, EventType.TEXT_MESSAGE_CONTENT, EventType.RUN_FINISHED]
    .map((type, index) => ({ seq: index + 1, runId: scope.runId, type, payload: { type, ...scope } })) as Awaited<ReturnType<typeof loadThreadEventsAfter>>);
  const checks: string[] = [];
  const tail = await createEventTail({ db: {} as Db, ...scope, authorize: async () => { checks.push("check"); return true; } });
  try {
    const frames = [];
    for await (const frame of tail) {
      frames.push(frame.type);
      checks.push(`frame ${frame.type}`);
    }
    expect(frames).toEqual([EventType.RUN_STARTED, EventType.TEXT_MESSAGE_CONTENT, EventType.RUN_FINISHED]);
    // Before the stream, after the page is read, then before each later frame the consumer takes.
    expect(checks).toEqual([
      "check", "check", `frame ${EventType.RUN_STARTED}`, "check", `frame ${EventType.TEXT_MESSAGE_CONTENT}`, "check", `frame ${EventType.RUN_FINISHED}`,
    ]);
  } finally {
    await tail.return?.();
  }
});

test.each([
  { subscribed: true, reads: 3 },
  { subscribed: false, reads: 41 },
])("an idle tail reads $reads times in ten seconds when subscribed is $subscribed", async ({ subscribed, reads }) => {
  vi.useFakeTimers();
  const load = vi.mocked(loadThreadEventsAfter).mockReset().mockResolvedValue([]);
  let notify: ((payload: string) => void) | undefined;
  const listen: DatabaseHandle["listen"] = async (channel, callback) => {
    if (channel === "ownbot_events") {
      if (!subscribed) throw new Error("Listener unavailable");
      notify = callback;
    }
    return { unlisten: async () => {} };
  };
  const tail = await createEventTail({ db: {} as Db, userId: "user", threadId: "thread", runId: "run", listen });
  const next = tail.next();
  try {
    await vi.advanceTimersByTimeAsync(10_000);
    expect(load).toHaveBeenCalledTimes(reads);
    if (notify) {
      notify("thread");
      await vi.advanceTimersByTimeAsync(0);
      expect(load).toHaveBeenCalledTimes(reads + 1);
    }
  } finally {
    await tail.return?.();
    await next;
    load.mockReset();
    vi.useRealTimers();
  }
});

test.each([false, true])("the tail replays a long run in order (commits after first read: %s)", async (lateCommit) => {
  const scope = { userId: "user", threadId: "thread", runId: "run" };
  const rows = Array.from({ length: 1101 }, (_, index) => {
    const type = index === 1100 ? EventType.RUN_FINISHED : EventType.TEXT_MESSAGE_CONTENT;
    return { seq: index + 1, runId: scope.runId, type, payload: { type, delta: String(index), ...scope } };
  });
  const load = vi.mocked(loadThreadEventsAfter).mockReset().mockImplementation(async (_db, input) => {
    const remaining = rows.slice(input.afterSeq);
    return remaining.slice(0, input.limit) as Awaited<ReturnType<typeof loadThreadEventsAfter>>;
  });
  if (lateCommit) {
    load.mockResolvedValueOnce([]);
    vi.mocked(getRunForThreadUser).mockResolvedValueOnce({
      status: "completed",
    } as NonNullable<Awaited<ReturnType<typeof getRunForThreadUser>>>);
  }
  const tail = await createEventTail({ db: {} as Db, ...scope });
  try {
    const frames = [];
    for await (const frame of tail) frames.push(frame);
    expect(frames).toEqual(rows.map(({ payload }) => payload));
    expect(load.mock.calls.map(([, input]) => input.afterSeq)).toEqual(lateCommit ? [0, 0, 500, 1000] : [0, 500, 1000]);
  } finally {
    await tail.return?.();
    load.mockReset();
  }
});

test("cursor reconnect reads bounded history pages up to the snapshot boundary", async () => {
  const rows = Array.from({ length: 1003 }, (_, index) => ({
    seq: index + 1, runId: "old-run", type: EventType.TEXT_MESSAGE_CONTENT,
    payload: { type: EventType.TEXT_MESSAGE_CONTENT, delta: String(index) },
  }));
  vi.mocked(loadEventTailSnapshot).mockResolvedValueOnce({
    events: rows.slice(0, 1001), replayThrough: 1001,
  } as Awaited<ReturnType<typeof loadEventTailSnapshot>>);
  const load = vi.mocked(loadThreadEventsAfter).mockReset().mockImplementation(async (_db, input) => {
    return rows.slice(input.afterSeq, input.throughSeq).slice(0, input.limit) as Awaited<ReturnType<typeof loadThreadEventsAfter>>;
  });
  const tail = await createEventTail({ db: {} as Db, userId: "user", threadId: "thread", after: 0 });
  try {
    const frames = [];
    for await (const frame of tail) frames.push(frame);
    expect(frames).toEqual(rows.slice(0, 1001).map(({ payload }) => payload));
    expect(load.mock.calls.map(([, input]) => input.afterSeq)).toEqual([0, 500, 1000]);
  } finally {
    await tail.return?.();
    load.mockReset();
  }
});

test.each(["ui_show", "html_render"] as const)("the durable tail requests the owner's latest %s preview once and accepts the canonical replacement", async (tool) => {
  const scope = { userId: crypto.randomUUID(), threadId: crypto.randomUUID(), runId: crypto.randomUUID() };
  const db = {} as Db;
  const listeners = new Map<string, Set<(payload: string) => void>>();
  const listen: DatabaseHandle["listen"] = async (channel, onMessage, ready) => {
    const current = listeners.get(channel) ?? new Set();
    current.add(onMessage);
    listeners.set(channel, current);
    ready?.();
    return { async unlisten() { current.delete(onMessage); } };
  };
  vi.mocked(notifyRunPreview).mockImplementation(async (_db, channel, packets) => {
    for (const packet of packets) for (const onMessage of listeners.get(channel) ?? []) onMessage(packet);
  });
  const surfaceId = crypto.randomUUID();
  const visual: Extract<RichUiPreview, { status: "building" }> = {
    status: "building", surfaceId, runId: scope.runId, tool: "ui_show", progressTokens: 2800,
    surface: { surfaceId, botName: "Scout", summary: "Orders", catalogId: A2UI_CATALOG, catalogRevision: 1, schemaVersion: "0.9.1", revision: 1,
      a2ui_operations: [
        { version: "v0.9", createSurface: { surfaceId, catalogId: A2UI_CATALOG } },
        { version: "v0.9", updateComponents: { surfaceId, components: [{ id: "root", component: "OwnBotComparison", data: { path: "/data" } }] } },
        { version: "v0.9", updateDataModel: { surfaceId, path: "/", value: { data: {
          title: "Orders", columns: ["Notes"], items: Array.from({ length: 16 }, (_, n) => ({ label: String(n), values: ["x".repeat(900)] })),
        } } } },
      ] },
  };
  const snapshot: RichUiPreview = tool === "ui_show" ? visual : {
    status: "building", surfaceId, runId: scope.runId, tool, progressTokens: 90_000,
    page: { title: "Orders", html: "<p>" + "x".repeat(300_000) + "</p>" },
  };
  const worker = createRunPreviewPublisher(db);
  const request = await worker.receiveRequests(listen, (incoming) =>
    incoming.userId === scope.userId && incoming.threadId === scope.threadId && incoming.runId === scope.runId ? [snapshot] : []);
  const stored: { type: string; payload: BaseEvent; seq: number; runId: string }[] = [];
  const write = (payload: BaseEvent) => {
    stored.push({ type: payload.type, payload, seq: stored.length + 1, runId: scope.runId });
    for (const onMessage of listeners.get("ownbot_events") ?? []) onMessage(scope.threadId);
  };
  vi.mocked(loadThreadEventsAfter).mockImplementation(async (_db, input) =>
    stored.filter(({ seq }) => seq > input.afterSeq) as Awaited<ReturnType<typeof loadThreadEventsAfter>>);
  write({ type: EventType.RUN_STARTED, ...scope } as BaseEvent);
  const tail = await createEventTail({ db, ...scope, listen });
  try {
    expect((await tail.next()).value.type).toBe(EventType.RUN_STARTED);
    expect(readRichUiPreview((await tail.next()).value)).toEqual(snapshot);
    expect(vi.mocked(notifyRunPreview).mock.calls.some(([, channel, packets]) =>
      channel === "ownbot_ui_previews" && packets.length > 1 && packets.every((packet) => Buffer.byteLength(packet) < 8_000))).toBe(true);
    worker.publish(scope, snapshot);
    worker.publish({ ...scope, userId: crypto.randomUUID() }, { ...snapshot, progressTokens: 3 });
    const final = { type: EventType.ACTIVITY_SNAPSHOT, activityType: A2UI_ACTIVITY, messageId: surfaceId, replace: true,
      content: { ...(tool === "ui_show" ? visual.surface : { surfaceId, botName: "Scout", summary: "Orders", revision: 1,
        htmlPage: { title: "Orders" } }), anchorMessageId: crypto.randomUUID(), toolCallId: crypto.randomUUID() } } as BaseEvent;
    write(final);
    write({ type: EventType.RUN_FINISHED, ...scope } as BaseEvent);
    expect((await tail.next()).value).toEqual(final);
    expect((await tail.next()).value.type).toBe(EventType.RUN_FINISHED);
    expect((await tail.next()).done).toBe(true);
  } finally {
    await tail.return?.();
    await request.unlisten();
  }
});
