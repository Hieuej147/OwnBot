import type { BaseEvent } from "@ag-ui/core";
import { verifyEvents } from "@ag-ui/client";
import { from, lastValueFrom, toArray } from "rxjs";
import { describe, expect, test } from "vitest";
import { createIngress } from "@ownbot/runner/agui/ingress.ts";
import { ANTIGRAVITY_RECORDED, recordedAntigravityRun } from "./agui-remote-fixtures.ts";

const IDS = { threadId: "ownbot-thread", runId: "ownbot-run" };

describe("Antigravity wrapper recording", () => {
  test.each(ANTIGRAVITY_RECORDED.runs.map((run) => [run.name, run] as const))("%s: passes OwnBot ingress and AG-UI verification", async (_name, run) => {
    expect(run.status).toBe(200);
    const ingress = createIngress(IDS);
    const output = run.frames.flatMap((event) => ingress.accept(JSON.stringify(event)));
    await lastValueFrom(from([{ type: "RUN_STARTED", ...IDS } as BaseEvent, ...output]).pipe(verifyEvents(), toArray()));
    expect(["finished", "remote_error"]).toContain(ingress.outcome.kind);
  });

  test("approval is a synthetic stable tool call followed by OwnBot's approval schema", () => {
    const run = recordedAntigravityRun("ask");
    const start = run.frames.find((event) => event.type === "TOOL_CALL_START")!;
    const interrupt = ((run.frames.at(-1)!.outcome as { interrupts: Array<Record<string, unknown>> }).interrupts[0])!;
    expect(start.toolCallName).toBe("delete_note");
    expect(start.toolCallId).toMatch(/^approval-[a-f0-9]{24}$/);
    expect(interrupt).toMatchObject({ reason: "tool_call", toolCallId: start.toolCallId });
    expect(interrupt.responseSchema).toEqual({
      type: "object",
      properties: { approved: { type: "boolean" }, reason: { type: "string" } },
      required: ["approved"],
    });
  });

  test("start_subagent STEP events are normalized into one attributed subagent segment", () => {
    const frames = recordedAntigravityRun("subagent").frames;
    const started = frames.filter((event) => event.type === "SUBAGENT_STARTED");
    const finished = frames.filter((event) => event.type === "SUBAGENT_FINISHED");
    expect(started).toHaveLength(1);
    expect(finished).toEqual([expect.objectContaining({ subagentRunId: started[0]!.subagentRunId })]);
    expect(frames.some((event) => event.type === "STEP_STARTED" || event.type === "STEP_FINISHED")).toBe(false);
    expect(frames.some((event) => event.subagentRunId === started[0]!.subagentRunId && event.type === "TOOL_CALL_RESULT")).toBe(true);
  });

  test("approving runs the tool and answers", () => {
    const frames = recordedAntigravityRun("approve").frames;
    expect(frames.some((event) => event.type === "TOOL_CALL_RESULT")).toBe(true);
    expect(frames.at(-1)).toMatchObject({ type: "RUN_FINISHED" });
    expect(frames.some((event) => event.type === "RUN_ERROR")).toBe(false);
  });

  test("rejecting an approval ends the turn normally and the thread stays usable", () => {
    const frames = recordedAntigravityRun("reject").frames;
    expect(frames.map((event) => event.type)).toEqual(["RUN_STARTED", "RUN_FINISHED"]);
    expect(frames.at(-1)!.outcome).toBeUndefined();

    const next = recordedAntigravityRun("after-reject");
    expect(next.frames.at(-1)).toMatchObject({ type: "RUN_FINISHED" });
    expect(next.frames.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").map((event) => event.delta).join("")).toBe("Still here after the rejection.");
    // The refused turn is halted: only the new message reaches the model, with no reply to the denial before it.
    expect(next.llmRequests).toHaveLength(1);
  });

  test("cancelling an approval ends the turn normally", () => {
    const frames = recordedAntigravityRun("cancel").frames;
    expect(frames.map((event) => event.type)).toEqual(["RUN_STARTED", "RUN_FINISHED"]);
    expect(frames.at(-1)!.outcome).toBeUndefined();
  });

  test("messages after the subagent's STEP_FINISHED stay attributed and nothing internal reaches the root", () => {
    const frames = recordedAntigravityRun("subagent").frames;
    const subagentRunId = frames.find((event) => event.type === "SUBAGENT_STARTED")!.subagentRunId;
    const finishedAt = frames.findIndex((event) => event.type === "SUBAGENT_FINISHED");
    const texts = frames.filter((event) => event.type.startsWith("TEXT_MESSAGE_"));
    const inSubagent = texts.filter((event) => event.subagentRunId === subagentRunId);
    const atRoot = texts.filter((event) => event.subagentRunId === undefined);
    const textOf = (events: typeof texts) => events.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").map((event) => String(event.delta));

    // The task the harness delivered to the subagent and the subagent's answer, after the bracket closed.
    expect(textOf(inSubagent).filter((text) => text.startsWith("[Message]"))).toHaveLength(1);
    expect(textOf(inSubagent).filter((text) => !text.startsWith("[Message]"))).toHaveLength(1);
    expect(inSubagent.every((event) => frames.indexOf(event) > finishedAt)).toBe(true);
    // START, CONTENT and END of a message agree on its owner.
    for (const messageId of new Set(texts.map((event) => event.messageId))) {
      const parts = texts.filter((event) => event.messageId === messageId);
      expect(parts.map((event) => event.type)).toEqual(["TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END"]);
      expect(new Set(parts.map((event) => event.subagentRunId)).size).toBe(1);
    }
    expect(textOf(atRoot).length).toBeGreaterThan(0);
    expect(textOf(atRoot).some((text) => text.includes("[Message]"))).toBe(false);
    expect(frames.at(-1)).toMatchObject({ type: "RUN_FINISHED" });
    expect(JSON.stringify(ANTIGRAVITY_RECORDED.runs.map((run) => run.frames))).not.toContain("ownbot_");
  });

  test("the endpoint-owned prompt reaches every recorded first model request", () => {
    for (const run of ANTIGRAVITY_RECORDED.runs.filter((entry) => entry.llmRequests.length > 0)) {
      expect(JSON.stringify(run.llmRequests[0]!.messages[0])).toContain("OwnBot's opt-in Antigravity sample agent");
    }
  });
});
