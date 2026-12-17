import type { BaseEvent } from "@ag-ui/core";
import { verifyEvents } from "@ag-ui/client";
import fc from "fast-check";
import { from, lastValueFrom, toArray } from "rxjs";
import { describe, expect, test } from "vitest";
import { sseData } from "@ownbot/adapters";
import { type Ingress, IngressError, REMOTE_MAX_INTERRUPTS, REMOTE_NAME_MAX_LENGTH, createIngress } from "@ownbot/runner/agui/ingress.ts";
import { AG_UI_FIXTURES } from "./agui-fixtures.ts";
import { HOSTILE_FRAME_FIXTURES, HOSTILE_LIMITS, HOSTILE_STREAM_FIXTURES } from "./agui-hostile-fixtures.ts";

/** The pure ingress of a remote run: validation, drops, rebuilt frames, RUN_*. */

const IDS = { threadId: "ownbot-thread", runId: "ownbot-run" };
const OWNBOT_STARTED = { type: "RUN_STARTED", ...IDS } as BaseEvent;

/** The fields each kept type may carry once rebuilt; anything else must have been dropped. */
const ALLOWED_FIELDS: Record<string, readonly string[]> = {
  RUN_FINISHED: ["type", "threadId", "runId", "outcome"],
  TEXT_MESSAGE_START: ["type", "messageId", "role", "subagentRunId"],
  TEXT_MESSAGE_CONTENT: ["type", "messageId", "delta", "subagentRunId"],
  TEXT_MESSAGE_END: ["type", "messageId", "subagentRunId"],
  REASONING_START: ["timestamp", "metadata", "type", "messageId", "subagentRunId"],
  REASONING_MESSAGE_START: ["timestamp", "metadata", "type", "messageId", "role", "subagentRunId"],
  REASONING_MESSAGE_CONTENT: ["timestamp", "metadata", "type", "messageId", "delta", "subagentRunId"],
  REASONING_MESSAGE_END: ["timestamp", "metadata", "type", "messageId", "subagentRunId"],
  REASONING_END: ["timestamp", "metadata", "type", "messageId", "subagentRunId"],
  TOOL_CALL_START: ["type", "toolCallId", "toolCallName", "parentMessageId", "subagentRunId"],
  TOOL_CALL_ARGS: ["type", "toolCallId", "delta", "subagentRunId"],
  TOOL_CALL_END: ["type", "toolCallId", "subagentRunId"],
  TOOL_CALL_RESULT: ["type", "messageId", "toolCallId", "content", "role", "subagentRunId"],
  SUBAGENT_STARTED: ["type", "subagentRunId", "name", "description", "parentSubagentRunId", "parentToolCallId", "parentMessageId"],
  SUBAGENT_FINISHED: ["type", "subagentRunId", "outcome"],
  SUBAGENT_ERROR: ["type", "subagentRunId", "message", "code"],
  MESSAGES_SNAPSHOT: ["type", "messages"],
  REASONING_ENCRYPTED_VALUE: ["type", "subtype", "entityId", "encryptedValue"],
};

const verified = (frames: BaseEvent[]) => lastValueFrom(from(frames).pipe(verifyEvents(), toArray()));

/** Feeds frames as JSON, one SSE event each; returns what came out, or the failure. */
function run(frames: readonly object[]): { ingress: Ingress; out: BaseEvent[]; failure?: string } {
  const ingress = createIngress(IDS);
  const out: BaseEvent[] = [];
  try {
    for (const frame of frames) out.push(...ingress.accept(JSON.stringify(frame)));
  } catch (error) {
    if (!(error instanceof IngressError)) throw error;
    return { ingress, out, failure: error.failure };
  }
  return { ingress, out };
}

async function* chunked(body: Array<string | number>): AsyncGenerator<Uint8Array> {
  for (const part of body) if (typeof part === "string") yield new TextEncoder().encode(part);
}

function expectRebuilt(frames: readonly BaseEvent[]): void {
  for (const frame of frames) {
    const allowed = ALLOWED_FIELDS[frame.type];
    expect(allowed, `unexpected type ${frame.type}`).toBeDefined();
    for (const key of Object.keys(frame)) expect(allowed, `${frame.type}.${key}`).toContain(key);
  }
}

describe("hostile frame fixtures", () => {
  for (const fixture of [...HOSTILE_FRAME_FIXTURES, ...HOSTILE_STREAM_FIXTURES.filter((entry) => entry.expected.layer === "frames")]) {
    test(fixture.name, async () => {
      const ingress = createIngress(IDS);
      const out: BaseEvent[] = [];
      let failure: string | undefined;
      try {
        for await (const data of sseData(chunked(fixture.body), { maxEventBytes: HOSTILE_LIMITS.maxEventBytes })) out.push(...ingress.accept(data));
      } catch (error) {
        if (!(error instanceof IngressError)) throw error;
        failure = error.failure;
      }
      const { expected } = fixture;
      if (expected.layer === "ingress") {
        expect(failure).toBe(expected.failure);
        return;
      }
      expect(failure).toBeUndefined();
      expectRebuilt(out);
      expect(await verified([OWNBOT_STARTED, ...out])).toHaveLength(out.length + 1);
      if (expected.layer === "accepted") {
        expect(out.map((frame) => frame.type)).toEqual(expected.types);
        expect(ingress.outcome.kind).toBe(expected.outcome);
      }
    });
  }

  test("event-after-terminal: what came after is counted as dropped", () => {
    const fixture = HOSTILE_FRAME_FIXTURES.find((entry) => entry.name === "hostile/event-after-terminal")!;
    const ingress = createIngress(IDS);
    for (const part of fixture.body) ingress.accept((part as string).slice("data: ".length).trim());
    expect(ingress.dropped.get("after_terminal")).toBe(5);
  });
});

describe("normalization of AG-UI integration streams", () => {
  for (const fixture of AG_UI_FIXTURES) {
    test(`${fixture.name}: verified, rebuilt, no chunks, RUN_FINISHED with OwnBot's ids`, async () => {
      const { ingress, out, failure } = run(fixture.frames);
      expect(failure).toBeUndefined();
      expect(out.some((frame) => frame.type.endsWith("_CHUNK"))).toBe(false);
      expectRebuilt(out);
      expect(await verified([OWNBOT_STARTED, ...out])).toHaveLength(out.length + 1);
      expect(out.at(-1)).toEqual({ type: "RUN_FINISHED", ...IDS, outcome: { type: "success" } });
      expect(ingress.outcome).toEqual({ kind: "finished" });
      // The text the integration streamed is all there, whatever form it came in.
      const text = (frames: readonly BaseEvent[]) =>
        frames.filter((frame) => frame.type === "TEXT_MESSAGE_CONTENT").map((frame) => (frame as unknown as { delta: string }).delta).join("");
      const source = fixture.frames.filter((frame) => frame.type === "TEXT_MESSAGE_CONTENT" || frame.type === "TEXT_MESSAGE_CHUNK");
      expect(text(out)).toBe(source.map((frame) => (frame as { delta?: string }).delta ?? "").join(""));
    });
  }

  test("claude-agent-sdk: the snapshot keeps the assistant and tool messages, never the user's", () => {
    const fixture = AG_UI_FIXTURES.find((entry) => entry.name === "claude-agent-sdk")!;
    const { out } = run(fixture.frames);
    const snapshot = out.find((frame) => frame.type === "MESSAGES_SNAPSHOT") as { messages: Array<{ role: string }> } | undefined;
    expect(snapshot).toBeDefined();
    expect(snapshot!.messages.map((message) => message.role)).toEqual(["assistant", "tool", "assistant"]);
  });
});

describe("rebuilt frames", () => {
  const started = { type: "RUN_STARTED", threadId: "remote-thread", runId: "remote-run" };
  const finished = { type: "RUN_FINISHED", threadId: "remote-thread", runId: "remote-run" };

  test("fields a remote adds never ride along: rawEvent, metadata, timestamp, ids on non-RUN events, unknown fields", () => {
    const { out } = run([
      { ...started, protocolVersion: "1.0", rawEvent: { secret: "x".repeat(100) } },
      { type: "TEXT_MESSAGE_START", messageId: "m1", role: "assistant", threadId: "t", runId: "r", timestamp: 1, metadata: { a: 1 }, future: true },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "hi", rawEvent: { big: true } },
      { type: "TEXT_MESSAGE_END", messageId: "m1" },
      { ...finished, result: { answer: 42 }, protocolVersion: "1.0" },
    ]);
    expect(out).toEqual([
      { type: "TEXT_MESSAGE_START", messageId: "m1", role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "hi" },
      { type: "TEXT_MESSAGE_END", messageId: "m1" },
      { type: "RUN_FINISHED", ...IDS, outcome: { type: "success" } },
    ]);
  });

  test("dropped types are counted, before ordering is checked (an unfinished step does not fail the run)", () => {
    const { ingress, out, failure } = run([
      started,
      { type: "RAW", event: { x: 1 } },
      { type: "STATE_SNAPSHOT", snapshot: { a: 1 } },
      { type: "STATE_DELTA", delta: [] },
      { type: "STEP_STARTED", stepName: "plan" },
      { type: "CUSTOM", name: "x", value: 1 },
      { type: "ACTIVITY_SNAPSHOT", messageId: "a1", activityType: "x", content: {} },
      { type: "REASONING_ENCRYPTED_VALUE", subtype: "message", entityId: "m1", encryptedValue: "e" },
      finished,
    ]);
    expect(failure).toBeUndefined();
    expect(out).toEqual([{ type: "RUN_FINISHED", ...IDS, outcome: { type: "success" } }]);
    expect(Object.fromEntries(ingress.dropped)).toEqual({
      RAW: 1,
      STATE_SNAPSHOT: 1,
      STATE_DELTA: 1,
      STEP_STARTED: 1,
      CUSTOM: 1,
      ACTIVITY_SNAPSHOT: 1,
      REASONING_ENCRYPTED_VALUE: 1,
    });
  });

  test("accepts legacy opaque fields that are discarded before verification", () => {
    const { failure, ingress, out } = run([
      { ...started, timestamp: 3.5, rawEvent: null, input: {
        threadId: "thread", runId: "run", messages: [], tools: [], context: [], forwardedProps: null,
      } },
      { type: "ACTIVITY_DELTA", messageId: "activity", activityType: "legacy", patch: [{ op: "custom" }] },
      { type: "STATE_DELTA", delta: [null] },
      { type: "RAW" },
      { ...finished, result: null, usage: [{ cacheWriteInputTokens: "ignored" }] },
    ]);
    expect(failure).toBeUndefined();
    expect(out).toEqual([{ type: "RUN_FINISHED", ...IDS, outcome: { type: "success" } }]);
    expect(ingress.usage).toEqual([{}]);
    expect(Object.fromEntries(ingress.dropped)).toEqual({ ACTIVITY_DELTA: 1, STATE_DELTA: 1, RAW: 1 });
  });

  test("passes malformed native A2UI to the frame gate without admitting its claimed activity identity", () => {
    const native = {
      type: "ACTIVITY_SNAPSHOT", activityType: "a2ui-surface", messageId: 42, content: "invalid",
    };
    const { ingress, out, failure } = run([
      native, started, { ...native, rawEvent: "private", subagentRunId: "unknown" }, finished, native,
    ]);
    expect(failure).toBeUndefined();
    expect(out).toEqual([native, { type: "RUN_FINISHED", ...IDS, outcome: { type: "success" } }]);
    expect(Object.fromEntries(ingress.dropped)).toEqual({ ACTIVITY_SNAPSHOT: 1, after_terminal: 1 });
  });

  test("keeps a remote plan snapshot for the frame gate, without unknown fields; other generic activity stays dropped", () => {
    const plan = { type: "ACTIVITY_SNAPSHOT", activityType: "PLAN", messageId: "plan-1", replace: true, content: { steps: [{ title: "Ship", status: "pending" }] } };
    const { ingress, out, failure } = run([
      plan, started, { ...plan, rawEvent: "private", timestamp: 1 },
      { type: "ACTIVITY_DELTA", activityType: "PLAN", messageId: "plan-1", patch: [] },
      { ...plan, messageId: 7 }, finished,
    ]);
    expect(failure).toBeUndefined();
    expect(out).toEqual([plan, { type: "RUN_FINISHED", ...IDS, outcome: { type: "success" } }]);
    expect(Object.fromEntries(ingress.dropped)).toEqual({ ACTIVITY_SNAPSHOT: 2, ACTIVITY_DELTA: 1 });
  });

  test("retains native append patches for the surface gate", () => {
    const ingress = createIngress(IDS);
    ingress.accept(JSON.stringify({ type: "RUN_STARTED", ...IDS }));
    const event = { type: "ACTIVITY_DELTA", activityType: "a2ui-surface", messageId: "surface",
      patch: [{ op: "add", path: "/operations/-", value: { version: "v0.9" } }] };
    expect(ingress.accept(JSON.stringify({ ...event, subagentRunId: "ignored" }))).toEqual([event]);
  });

  test("chunks become START/CONTENT; a chunked message is closed by the next other event, or left open for the executor", () => {
    const chunks = [{ type: "TEXT_MESSAGE_CHUNK", messageId: "m1", delta: "a" }, { type: "TEXT_MESSAGE_CHUNK", messageId: "m1", delta: "b" }];
    expect(run([started, ...chunks, finished]).out.map((frame) => frame.type)).toEqual([
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_END",
      "RUN_FINISHED",
    ]);
    expect(run([started, ...chunks]).out.map((frame) => frame.type)).toEqual(["TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_CONTENT"]);
  });

  test("RUN_ERROR ends the run as the outcome, cut short, with no frame; usage is kept", () => {
    const { ingress, out } = run([
      started,
      { type: "RUN_ERROR", message: `boom ${"z".repeat(500)}`, code: "RATE_LIMIT", usage: [{ provider: "p", model: "m", inputTokens: 3, extra: "dropped" }] },
      { type: "TEXT_MESSAGE_START", messageId: "late", role: "assistant" },
    ]);
    expect(out).toEqual([]);
    expect(ingress.outcome).toMatchObject({ kind: "remote_error", code: "RATE_LIMIT" });
    expect(Array.from((ingress.outcome as { message: string }).message)).toHaveLength(200);
    expect(ingress.usage).toEqual([{ provider: "p", model: "m", inputTokens: 3 }]);
    expect(ingress.dropped.get("after_terminal")).toBe(1);
  });

  test("RUN_FINISHED usage is read, not sent on", () => {
    const { ingress, out } = run([started, { ...finished, usage: [{ model: "a", outputTokens: 5 }, { model: "b", inputTokens: 1 }] }]);
    expect(out).toEqual([{ type: "RUN_FINISHED", ...IDS, outcome: { type: "success" } }]);
    expect(ingress.usage).toEqual([{ model: "a", outputTokens: 5 }, { model: "b", inputTokens: 1 }]);
  });

  test("AG-UI 1.0 checks wire IDs, handles tool parts, and reports a late failed terminal", () => {
    const wire = { threadId: "wire-thread", runId: "wire-run" };
    const start = { type: "RUN_STARTED", protocolVersion: "1.0", ...wire };
    const ingress = createIngress(IDS, wire);
    const accept = (frame: object) => ingress.accept(JSON.stringify(frame));
    expect(accept(start)).toEqual([]);
    expect(accept({ type: "FUTURE_EVENT", body: { secret: "ignored" } })).toEqual([]);
    expect(ingress.dropped.get("unknown_event")).toBe(1);
    accept({ type: "TOOL_CALL_START", toolCallId: "call", toolCallName: "example" });
    accept({ type: "TOOL_CALL_END", toolCallId: "call" });
    expect(accept({ type: "TOOL_CALL_RESULT", messageId: "tool", toolCallId: "call", content: [
      { type: "text", text: "Output" },
      { type: "image", source: { type: "url", value: "https://example.com/sample.png" } },
    ] })).toEqual([{ type: "TOOL_CALL_RESULT", messageId: "tool", toolCallId: "call", role: "tool", content: "Output" }]);
    expect(ingress.dropped.get("tool_result_media")).toBe(1);
    expect(accept({ type: "RUN_FINISHED", ...wire })).toMatchObject([{ type: "RUN_FINISHED", ...IDS }]);
    expect(accept({ type: "RUN_ERROR", code: "late", message: "Cleanup failed" })).toEqual([]);
    expect(ingress.outcome).toMatchObject({ kind: "remote_error", code: "late" });
    expect(() => createIngress(IDS, wire).accept(JSON.stringify({ ...start, runId: "foreign" })))
      .toThrowError(expect.objectContaining({ failure: "wire_id_mismatch" }));
  });

  test("AG-UI 1.0 distinguishes cancellation from success", () => {
    const modernStart = { ...started, protocolVersion: "1.0" };
    expect(run([modernStart, { ...finished, outcome: { type: "cancelled" } }]).out)
      .toMatchObject([{ type: "RUN_FINISHED", outcome: { type: "cancelled" } }]);
    expect(run([started, { ...finished, outcome: { type: "cancelled" } }]).failure).toBe("invalid_event");
  });

  test("strips future 1.x discriminators and still rejects malformed known fields", () => {
    const start = { ...started, protocolVersion: "1.1" };
    const events = [
      start,
      { type: "TEXT_MESSAGE_START", messageId: "answer", role: "future_role" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "answer", delta: "Text" },
      { type: "TEXT_MESSAGE_END", messageId: "answer" },
      { ...finished, outcome: { type: "future_outcome" } },
    ];
    const result = run(events);
    expect(result.failure).toBeUndefined();
    expect(result.out[0]).toMatchObject({ role: "assistant" });
    expect(result.out.at(-1)).toMatchObject({ outcome: { type: "success" } });
    expect(result.ingress.dropped.get("unknown_union_member")).toBe(2);
    expect(run([start, { ...events[1], role: 1 }]).failure).toBe("invalid_event");
  });

  test("a legacy explicit protocol marker and the unversioned profile have identical frames", () => {
    expect(run([{ ...started, protocolVersion: "0.0.59" }, finished]).out).toEqual(run([started, finished]).out);
  });

  test("names are cut to the limit", () => {
    const long = "n".repeat(REMOTE_NAME_MAX_LENGTH + 50);
    const { out } = run([
      started,
      { type: "TOOL_CALL_START", toolCallId: "c1", toolCallName: long },
      { type: "TOOL_CALL_END", toolCallId: "c1" },
      { type: "SUBAGENT_STARTED", subagentRunId: "s1", name: long },
      { type: "SUBAGENT_FINISHED", subagentRunId: "s1" },
    ]);
    expect((out[0] as unknown as { toolCallName: string }).toolCallName).toHaveLength(REMOTE_NAME_MAX_LENGTH);
    expect((out[2] as unknown as { name: string }).name).toHaveLength(REMOTE_NAME_MAX_LENGTH);
  });

  const call = [
    { type: "TOOL_CALL_START", toolCallId: "c1", toolCallName: "delete_file" },
    { type: "TOOL_CALL_ARGS", toolCallId: "c1", delta: "{}" },
    { type: "TOOL_CALL_END", toolCallId: "c1" },
  ];
  const interrupted = (interrupts: object[]) => ({ ...finished, outcome: { type: "interrupt", interrupts } });

  test("an approval interrupt for a tool call of the run is kept, rebuilt", () => {
    const schema = { type: "object", properties: { approved: { type: "boolean" }, reason: { type: "string" } }, required: ["approved"] };
    const { out, failure } = run([
      started,
      ...call,
      interrupted([{ id: "i1", reason: "tool_call", toolCallId: "c1", message: "OK?", responseSchema: schema, metadata: { remote: true }, subagentRunId: "s9" }]),
    ]);
    expect(failure).toBeUndefined();
    expect(out.at(-1)).toEqual({
      type: "RUN_FINISHED",
      ...IDS,
      outcome: { type: "interrupt", interrupts: [{ id: "i1", reason: "tool_call", toolCallId: "c1", message: "OK?", subagentRunId: "s9" }] },
    });
  });

  test("an approval whose schema also offers optional edited arguments is kept (pydantic-ai)", () => {
    // pydantic_ai_slim 2.57.0 ui/ag_ui/_interrupt.py _ResumePayload: approved, editedArgs?, reason?.
    const schema = {
      type: "object",
      properties: { approved: { type: "boolean" }, editedArgs: { type: "object" }, reason: { type: "string" } },
      required: ["approved"],
    };
    const { out, failure } = run([started, ...call, interrupted([{ id: "interrupt_c1", reason: "tool_call", toolCallId: "c1", responseSchema: schema }])]);
    expect(failure).toBeUndefined();
    expect(out.at(-1)).toMatchObject({ outcome: { type: "interrupt", interrupts: [{ id: "interrupt_c1", toolCallId: "c1" }] } });
  });

  test.each([
    ["another reason", { id: "i1", reason: "input_required", toolCallId: "c1" }],
    ["edited arguments of the wrong type", { id: "i1", reason: "tool_call", toolCallId: "c1", responseSchema: { type: "object", properties: { approved: { type: "boolean" }, editedArgs: { type: "string" } } } }],
    ["edited arguments required", { id: "i1", reason: "tool_call", toolCallId: "c1", responseSchema: { type: "object", properties: { approved: { type: "boolean" }, editedArgs: { type: "object" } }, required: ["approved", "editedArgs"] } }],
    ["edited arguments without approved", { id: "i1", reason: "tool_call", toolCallId: "c1", responseSchema: { type: "object", properties: { editedArgs: { type: "object" } } } }],
    ["no tool call", { id: "i1", reason: "tool_call" }],
    ["a free-form answer", { id: "i1", reason: "tool_call", toolCallId: "c1", responseSchema: { type: "object", properties: { text: { type: "string" } } } }],
    ["approved of the wrong type", { id: "i1", reason: "tool_call", toolCallId: "c1", responseSchema: { type: "object", properties: { approved: { type: "string" } } } }],
    ["a required field the client never sends", { id: "i1", reason: "tool_call", toolCallId: "c1", responseSchema: { type: "object", properties: { approved: { type: "boolean" } }, required: ["approved", "edits"] } }],
  ])("an interrupt that is not an approval is refused: %s", (_name, interrupt) => {
    expect(run([started, ...call, interrupted([interrupt])]).failure).toBe("unsupported_interrupt");
  });

  test("an interrupt may name a call the stream announced only in a snapshot (ag-ui-langgraph)", () => {
    const snapshot = {
      type: "MESSAGES_SNAPSHOT",
      messages: [
        { id: "u1", role: "user", content: "Xoá ghi chú" },
        { id: "a1", role: "assistant", content: "", toolCalls: [{ id: "c-snap", type: "function", function: { name: "delete_note", arguments: "{}" } }] },
      ],
    };
    const { out, failure } = run([started, snapshot, interrupted([{ id: "i1", reason: "tool_call", toolCallId: "c-snap" }])]);
    expect(failure).toBeUndefined();
    expect(out.at(-1)).toMatchObject({ outcome: { type: "interrupt", interrupts: [{ id: "i1", toolCallId: "c-snap" }] } });
  });

  test.each([
    ["neither started nor in a snapshot", [started]],
    ["only in a user message's snapshot entry", [started, { type: "MESSAGES_SNAPSHOT", messages: [{ id: "u1", role: "user", content: "c-snap" }] }]],
    ["only a tool result names it", [started, { type: "MESSAGES_SNAPSHOT", messages: [{ id: "t1", role: "tool", toolCallId: "c-snap", content: "x" }] }]],
  ])("an interrupt about a call the stream never announced is refused: %s", (_name, frames) => {
    expect(run([...frames, interrupted([{ id: "i1", reason: "tool_call", toolCallId: "c-snap" }])]).failure).toBe("unknown_tool_call");
  });

  test(`more than ${REMOTE_MAX_INTERRUPTS} interrupts are refused`, () => {
    const many = Array.from({ length: REMOTE_MAX_INTERRUPTS + 1 }, (_, index) => ({ id: `i${index}`, reason: "tool_call", toolCallId: "c1" }));
    expect(run([started, ...call, interrupted(many)]).failure).toBe("unsupported_interrupt");
  });

  test.each([
    ["an event before RUN_STARTED", [{ type: "TEXT_MESSAGE_START", messageId: "m1", role: "assistant" }], "out_of_order"],
    ["content outside a message", [started, { type: "TEXT_MESSAGE_CONTENT", messageId: "nope", delta: "x" }], "out_of_order"],
    ["RUN_FINISHED with a message open", [started, { type: "TEXT_MESSAGE_START", messageId: "m1", role: "assistant" }, finished], "out_of_order"],
    ["a negative token count", [started, { ...finished, usage: [{ inputTokens: -1 }] }], "invalid_event"],
    ["an outcome with an unknown key", [started, { ...finished, outcome: { type: "success", extra: 1 } }], "invalid_event"],
    ["a developer message", [started, { type: "TEXT_MESSAGE_START", messageId: "m1", role: "developer" }], "role_not_allowed"],
    ["a chunk with role user", [started, { type: "TEXT_MESSAGE_CHUNK", messageId: "m1", role: "user", delta: "x" }], "role_not_allowed"],
  ])("refused: %s", (_name, frames, failure) => {
    expect(run(frames).failure).toBe(failure);
  });
});

describe("provider state (REASONING_ENCRYPTED_VALUE)", () => {
  const started = { type: "RUN_STARTED", threadId: "remote-thread", runId: "remote-run" };
  const finished = { type: "RUN_FINISHED", threadId: "remote-thread", runId: "remote-run" };
  const call = [
    { type: "TEXT_MESSAGE_START", messageId: "a1", role: "assistant" },
    { type: "TEXT_MESSAGE_END", messageId: "a1" },
    { type: "TOOL_CALL_START", toolCallId: "c1", toolCallName: "delete_note", parentMessageId: "a1" },
    { type: "TOOL_CALL_ARGS", toolCallId: "c1", delta: "{}" },
    { type: "TOOL_CALL_END", toolCallId: "c1" },
  ];
  const result = { type: "TOOL_CALL_RESULT", messageId: "t1", toolCallId: "c1", content: "done" };
  const state = (subtype: string, entityId: string, extra: object = {}) => ({
    type: "REASONING_ENCRYPTED_VALUE",
    subtype,
    entityId,
    encryptedValue: `state-of-${entityId}`,
    ...extra,
  });
  const states = (frames: readonly BaseEvent[]) => frames.filter((frame) => frame.type === "REASONING_ENCRYPTED_VALUE");

  test("about a tool call of the run: kept, rebuilt from type, subtype, entityId, encryptedValue only", async () => {
    const { ingress, out, failure } = run([
      started,
      ...call,
      state("tool-call", "c1", { metadata: { ownbot: { source: { kind: "local" } } }, rawEvent: { x: 1 }, timestamp: 1, subagentRunId: "s9", future: true }),
      finished,
    ]);
    expect(failure).toBeUndefined();
    expect(states(out)).toEqual([{ type: "REASONING_ENCRYPTED_VALUE", subtype: "tool-call", entityId: "c1", encryptedValue: "state-of-c1" }]);
    expectRebuilt(out);
    expect(await verified([OWNBOT_STARTED, ...out])).toHaveLength(out.length + 1);
    expect(ingress.dropped.size).toBe(0);
  });

  test("about a tool message of the run (its TOOL_CALL_RESULT or a snapshot's tool message): kept", async () => {
    const snapshot = {
      type: "MESSAGES_SNAPSHOT",
      messages: [
        { id: "a2", role: "assistant", content: "", toolCalls: [{ id: "c-snap", type: "function", function: { name: "t", arguments: "{}" } }] },
        { id: "t-snap", role: "tool", toolCallId: "c-snap", content: "ok" },
      ],
    };
    const { out, failure } = run([started, ...call, result, state("message", "t1"), snapshot, state("tool-call", "c-snap"), state("message", "t-snap"), finished]);
    expect(failure).toBeUndefined();
    expect(states(out).map((frame) => (frame as unknown as { entityId: string }).entityId)).toEqual(["t1", "c-snap", "t-snap"]);
    expect(await verified([OWNBOT_STARTED, ...out])).toHaveLength(out.length + 1);
  });

  test.each([
    ["an assistant message", [started, ...call, state("message", "a1")]],
    ["a reasoning message", [started, { type: "REASONING_START", messageId: "r1" }, { type: "REASONING_END", messageId: "r1" }, state("message", "r1")]],
    ["a tool call the stream never announced", [started, ...call, state("tool-call", "c-unknown")]],
    ["a tool call named as a message", [started, ...call, state("message", "c1")]],
    ["a tool message named as a tool call", [started, ...call, result, state("tool-call", "t1")]],
    ["anything before RUN_STARTED", [state("tool-call", "c1"), started]],
  ])("dropped and counted, never failing the run: %s", (_name, frames) => {
    const { ingress, out, failure } = run([...frames, finished]);
    expect(failure).toBeUndefined();
    expect(states(out)).toEqual([]);
    expect(out.at(-1)).toMatchObject({ type: "RUN_FINISHED" });
    expect(ingress.dropped.get("REASONING_ENCRYPTED_VALUE")).toBe(1);
  });
});

describe("property: whatever the remote sends, what goes out verifies", () => {
  const id = fc.constantFrom("a", "b", "c");
  const junk = fc.record({ rawEvent: fc.anything(), timestamp: fc.integer(), extra: fc.string() }, { requiredKeys: [] });
  const event = fc.oneof(
    fc.record({ type: fc.constant("TEXT_MESSAGE_START"), messageId: id, role: fc.constantFrom("assistant", "user") }),
    fc.record({ type: fc.constant("TEXT_MESSAGE_CONTENT"), messageId: id, delta: fc.string() }),
    fc.record({ type: fc.constant("TEXT_MESSAGE_END"), messageId: id }),
    fc.record({ type: fc.constant("TEXT_MESSAGE_CHUNK"), messageId: id, delta: fc.string() }),
    fc.record({ type: fc.constant("TOOL_CALL_START"), toolCallId: id, toolCallName: fc.string() }),
    fc.record({ type: fc.constant("TOOL_CALL_ARGS"), toolCallId: id, delta: fc.string() }),
    fc.record({ type: fc.constant("TOOL_CALL_END"), toolCallId: id }),
    fc.record({ type: fc.constant("TOOL_CALL_CHUNK"), toolCallId: id, toolCallName: fc.string(), delta: fc.string() }),
    fc.record({ type: fc.constant("TOOL_CALL_RESULT"), messageId: id, toolCallId: id, content: fc.string() }),
    fc.record({ type: fc.constant("REASONING_MESSAGE_START"), messageId: id, role: fc.constant("reasoning") }),
    fc.record({ type: fc.constant("REASONING_MESSAGE_CONTENT"), messageId: id, delta: fc.string() }),
    fc.record({ type: fc.constant("REASONING_MESSAGE_END"), messageId: id }),
    fc.record({ type: fc.constant("SUBAGENT_STARTED"), subagentRunId: id, name: fc.string() }),
    fc.record({ type: fc.constant("SUBAGENT_FINISHED"), subagentRunId: id }),
    fc.record({ type: fc.constant("REASONING_ENCRYPTED_VALUE"), subtype: fc.constantFrom("tool-call", "message"), entityId: id, encryptedValue: fc.string() }),
    fc.record({ type: fc.constant("STEP_STARTED"), stepName: id }),
    fc.record({ type: fc.constant("RAW"), event: fc.anything() }),
    fc.record({ type: fc.constant("CUSTOM"), name: fc.string(), value: fc.anything() }),
    fc.record({ type: fc.constant("RUN_STARTED"), threadId: id, runId: id }),
    fc.record({ type: fc.constant("RUN_FINISHED"), threadId: id, runId: id }),
    fc.record({ type: fc.constant("RUN_ERROR"), message: fc.string() }),
  );
  const stream = fc.tuple(fc.array(fc.tuple(event, junk).map(([base, extra]) => ({ ...extra, ...base })), { maxLength: 30 }), fc.boolean());

  test("prefixed with OwnBot's RUN_STARTED, the output always passes verifyEvents and is rebuilt", async () => {
    await fc.assert(
      fc.asyncProperty(stream, async ([events, startFirst]) => {
        const frames = startFirst ? [{ type: "RUN_STARTED", threadId: "x", runId: "y" }, ...events] : events;
        const { out } = run(frames);
        expectRebuilt(out);
        expect(out.some((frame) => frame.type.endsWith("_CHUNK"))).toBe(false);
        expect(await verified([OWNBOT_STARTED, ...out])).toHaveLength(out.length + 1);
        for (const frame of out) if (frame.type === "RUN_FINISHED") expect(frame).toMatchObject(IDS);
      }),
      { numRuns: 2000 },
    );
  });
});
