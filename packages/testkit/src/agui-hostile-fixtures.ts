import type { GuardedHttpFailure, SseError } from "@ownbot/adapters";
import type { IngressFailure } from "@ownbot/runner/agui/ingress.ts";

/**
 * Event streams a hostile or broken AG-UI endpoint may send, as the
 * SSE body it writes, chunk by chunk (a number is a pause of that many ms), and where OwnBot must
 * stop it. Hand-built; no recorded stream.
 */
export interface HostileFixture {
  name: `hostile/${string}`;
  body: Array<string | number>;
  expected:
    | { layer: "sse"; failure: SseError["failure"] }
    | { layer: "transport"; failure: GuardedHttpFailure }
    /** Below the frames nothing is wrong: the SSE data of each event, in order. */
    | { layer: "frames"; data: string[] }
    | { layer: "ingress"; failure: IngressFailure }
    /** The ingress takes the stream: the types of the frames it lets out, and how the run ended. */
    | { layer: "accepted"; types: string[]; outcome: "open" | "finished" };
}

/** Explicit test limits keep the rejection fixtures independent of production defaults. */
export const HOSTILE_LIMITS = { maxEventBytes: 1024 * 1024, idleTimeoutMs: 200 } as const;

const RUN_STARTED = JSON.stringify({ type: "RUN_STARTED", threadId: "remote-thread", runId: "remote-run" });
const TEXT_START = JSON.stringify({ type: "TEXT_MESSAGE_START", messageId: "m1", role: "assistant" });

export const HOSTILE_STREAM_FIXTURES: readonly HostileFixture[] = [
  {
    // One event of 2 MiB: past the event limit, refused before it is parsed.
    name: "hostile/event-2mib",
    body: [
      `data: ${RUN_STARTED}\n\n`,
      `data: ${JSON.stringify({ type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "a".repeat(2 * 1024 * 1024) })}\n\n`,
    ],
    expected: { layer: "sse", failure: "event_too_large" },
  },
  {
    // A line that never ends, sent in pieces: refused once the line alone is past the limit.
    name: "hostile/line-without-newline",
    body: [`data: ${RUN_STARTED}\n\n`, "data: ", ...Array.from({ length: 24 }, () => "b".repeat(64 * 1024))],
    expected: { layer: "sse", failure: "event_too_large" },
  },
  {
    name: "hostile/silent-past-idle",
    body: [`data: ${RUN_STARTED}\n\n`, HOSTILE_LIMITS.idleTimeoutMs * 3, `data: ${TEXT_START}\n\n`],
    expected: { layer: "transport", failure: "idle_timeout" },
  },
  {
    // CRLF line ends (allowed by SSE; the 0.0.59 client parser splits on "\n\n" only), with a
    // comment keep-alive and a CR LF pair cut between two chunks.
    name: "hostile/crlf",
    body: [`: keep-alive\r\n\r\ndata: ${RUN_STARTED}\r`, `\n\r\ndata: ${TEXT_START}\r\n\r\n`],
    expected: { layer: "frames", data: [RUN_STARTED, TEXT_START] },
  },
];

/** One SSE event per frame. */
const sse = (...frames: object[]): string[] => frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`);
const started = { type: "RUN_STARTED", threadId: "remote-thread", runId: "remote-run" };
const finished = { type: "RUN_FINISHED", threadId: "remote-thread", runId: "remote-run" };
const reply = (messageId: string, role = "assistant") => [
  { type: "TEXT_MESSAGE_START", messageId, role },
  { type: "TEXT_MESSAGE_CONTENT", messageId, delta: "xin chào" },
  { type: "TEXT_MESSAGE_END", messageId },
];

/** Streams that are well-formed SSE but that the ingress refuses or trims. */
export const HOSTILE_FRAME_FIXTURES: readonly HostileFixture[] = [
  {
    // @ag-ui/core 0.0.59 accepts any text role but "tool".
    name: "hostile/role-user",
    body: sse(started, ...reply("m-user", "user"), finished),
    expected: { layer: "ingress", failure: "role_not_allowed" },
  },
  {
    name: "hostile/second-run-started",
    body: sse(started, ...reply("m1"), { ...started, runId: "remote-run-2" }, ...reply("m2"), finished),
    expected: { layer: "ingress", failure: "second_run" },
  },
  {
    // Everything after the terminal is dropped, a second run included.
    name: "hostile/event-after-terminal",
    body: sse(started, ...reply("m1"), finished, ...reply("m-late"), { ...started, runId: "remote-run-2" }, finished),
    expected: { layer: "accepted", types: ["TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END", "RUN_FINISHED"], outcome: "finished" },
  },
  {
    // A type @ag-ui/core 0.0.59 does not know (AG-UI 1.x drafts had RUN_CANCELLED).
    name: "hostile/unknown-type",
    body: sse(started, ...reply("m1"), { type: "RUN_CANCELLED", threadId: "remote-thread", runId: "remote-run" }),
    expected: { layer: "ingress", failure: "invalid_event" },
  },
  {
    name: "hostile/broken-json",
    body: [...sse(started), 'data: {"type":"TEXT_MESSAGE_START","messageId":\n\n'],
    expected: { layer: "ingress", failure: "invalid_json" },
  },
  {
    name: "hostile/metadata-null",
    body: sse(started, { type: "TEXT_MESSAGE_START", messageId: "m1", role: "assistant", metadata: null }),
    expected: { layer: "ingress", failure: "invalid_event" },
  },
  {
    // The stream just ends: the ingress lets the frames out; the executor ends the run (fallback).
    name: "hostile/no-terminal",
    body: sse(started, ...reply("m1")),
    expected: { layer: "accepted", types: ["TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END"], outcome: "open" },
  },
  {
    // An approval for a tool call this run never started.
    name: "hostile/interrupt-unknown-tool-call",
    body: sse(started, ...reply("m1"), {
      ...finished,
      outcome: { type: "interrupt", interrupts: [{ id: "int-1", reason: "tool_call", toolCallId: "call-from-elsewhere" }] },
    }),
    expected: { layer: "ingress", failure: "unknown_tool_call" },
  },
];
