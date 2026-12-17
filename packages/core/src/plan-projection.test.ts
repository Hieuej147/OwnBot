import { describe, expect, test } from "vitest";
import { readMessageContent, toMessageContent } from "./message.ts";
import { type StoredEvent, projectMessages, touchedMessageContents } from "./project.ts";

const R = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";

function log(rows: Array<[string, Record<string, unknown>, string?]>): StoredEvent[] {
  return rows.map(([type, payload, runId], index) => ({ seq: index + 1, type, payload: { type, ...payload }, runId: runId ?? R, createdAt: new Date(Date.UTC(2026, 11, 17, 10, 0, index)) }));
}

const plan = (statuses: string[], extra: Record<string, unknown> = {}): [string, Record<string, unknown>] =>
  ["ACTIVITY_SNAPSHOT", { messageId: "plan-1", activityType: "PLAN", replace: true, content: { steps: statuses.map((status, index) => ({ title: `Bước ${index + 1}`, status })) }, ...extra }];
const text = (messageId: string, delta: string): Array<[string, Record<string, unknown>]> => [
  ["TEXT_MESSAGE_START", { messageId, role: "assistant" }],
  ["TEXT_MESSAGE_CONTENT", { messageId, delta }],
  ["TEXT_MESSAGE_END", { messageId }],
];

describe("PLAN activity projection", () => {
  test("the run's latest plan goes on its first assistant message, even when the plan came first", () => {
    const projected = projectMessages(log([
      plan(["in_progress", "pending"]),
      ...text("assistant-1", "Working."),
      plan(["completed", "in_progress"]),
      ...text("assistant-2", "Done."),
      plan(["completed", "completed"]),
    ]));
    expect(projected.find((message) => message.id === "assistant-1")?.plan).toEqual({ steps: [
      { title: "Bước 1", status: "completed" }, { title: "Bước 2", status: "completed" },
    ] });
    expect(projected.find((message) => message.id === "assistant-2")?.plan).toBeUndefined();
  });

  test("a plan stays with its run, and a subagent's or malformed plan is not projected", () => {
    const projected = projectMessages(log([
      ...text("assistant-1", "First run."),
      ["TEXT_MESSAGE_START", { messageId: "assistant-2", role: "assistant" }, OTHER],
      plan(["pending"], { subagentRunId: "sub-1" }),
      ["ACTIVITY_SNAPSHOT", { messageId: "plan-2", activityType: "PLAN", content: { steps: [] } }],
    ]));
    expect(projected.map((message) => message.plan)).toEqual([undefined, undefined]);
  });

  test("a new plan snapshot rewrites the message that holds the plan, and its content round-trips", () => {
    const events = log([...text("assistant-1", "Working."), plan(["in_progress"])]);
    const touched = touchedMessageContents(events, events.slice(-1));
    expect(touched.map(({ id }) => id)).toEqual(["assistant-1"]);
    const stored = readMessageContent(touched[0]!.content);
    expect(stored.plan).toEqual({ steps: [{ title: "Bước 1", status: "in_progress" }] });
    expect(readMessageContent(toMessageContent("assistant", stored))).toEqual(stored);
  });
});
