import { describe, expect, test } from "vitest";
import { AnswerApprovalBodySchema } from "./approvals.ts";
import { AskUserArgsSchema, EFFECT_STATUSES, EFFECT_TRANSITIONS, INITIAL_EFFECT_STATUSES, InterruptOriginSchema } from "./interrupts.ts";

describe("InterruptOriginSchema (Interrupt.metadata.ownbot)", () => {
  test("only kind is required; every origin field is optional", () => {
    expect(InterruptOriginSchema.parse({ kind: "approval_required" })).toEqual({ kind: "approval_required" });
    const remote = {
      kind: "remote_approval",
      botId: "b",
      threadId: "t",
      runId: "r",
      toolCallId: "T",
      toolName: "search",
      subagentRunId: "S2",
      parentSubagentRunId: "S1",
      parentToolCallId: "P2",
    };
    expect(InterruptOriginSchema.parse(remote)).toEqual(remote);
  });

  test("strict: an unknown kind or field is refused", () => {
    expect(InterruptOriginSchema.safeParse({ kind: "tool_call" }).success).toBe(false);
    expect(InterruptOriginSchema.safeParse({ kind: "question", args: "{}" }).success).toBe(false);
  });
});

describe("effect ledger", () => {
  test("every transition names a known status; final statuses have none", () => {
    for (const from of EFFECT_STATUSES) {
      for (const to of EFFECT_TRANSITIONS[from]) expect(EFFECT_STATUSES).toContain(to);
    }
    const final = EFFECT_STATUSES.filter((status) => EFFECT_TRANSITIONS[status].length === 0);
    expect(final.sort()).toEqual(["completed", "denied", "done_by_person", "expired", "failed", "uncertain"]);
  });

  test("an effect starts intended or executing, and only executing can end uncertain", () => {
    expect([...INITIAL_EFFECT_STATUSES]).toEqual(["intended", "executing"]);
    expect(EFFECT_STATUSES.filter((from) => EFFECT_TRANSITIONS[from].includes("uncertain"))).toEqual(["executing"]);
  });
});

const question = "x".repeat(500);
const header = "h".repeat(60);
const detail = "d".repeat(1000);
const option = { label: "l".repeat(80), description: "d".repeat(200) };

test("preserves custom question IDs and supplies IDs by position", () => {
  const questions = [{ question, header, detail, isSecret: true, options: Array(4).fill(option) }, { id: "custom", question }, { question }];
  expect(AskUserArgsSchema.parse({ questions }).questions).toEqual([
    { ...questions[0], id: "q1" }, questions[1], { ...questions[2], id: "q3" },
  ]);
});

test.each([
  [],
  Array(4).fill({ question }),
  [{ question: "" }],
  [{ question: question + "x" }],
  [{ question, header: header + "x" }],
  [{ question, detail: detail + "x" }],
  [{ question, options: Array(5).fill(option) }],
  [{ question, options: [{ ...option, label: option.label + "x" }] }],
  [{ question, options: [{ ...option, description: option.description + "x" }] }],
  [{ question, options: [{ ...option, extra: true }] }],
  [{ question, extra: true }],
  [{ question }, { question, id: "q1" }],
].map((questions) => ({ questions })))("rejects invalid question input %#", ({ questions }) => {
  expect(AskUserArgsSchema.safeParse({ questions }).success).toBe(false);
});

test("keeps question and approval answers strict", () => {
  const body = { answers: [{ questionId: "q1", answer: "a".repeat(2000) }] };
  expect(AnswerApprovalBodySchema.parse(body)).toEqual(body);
  expect(AnswerApprovalBodySchema.parse({ skipped: true })).toEqual({ skipped: true });
  for (const invalid of [
    { ...body, approved: true }, { skipped: false }, { skipped: true, doneByPerson: true }, { answers: [] },
    { answers: [{ questionId: "q1", answer: "a".repeat(2001) }] },
  ]) expect(AnswerApprovalBodySchema.safeParse(invalid).success).toBe(false);
});
