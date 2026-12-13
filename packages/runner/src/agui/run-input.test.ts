import { describe, expect, test } from "vitest";
import { RunInputError, parseRunInput } from "./run-input.ts";

const threadId = "11111111-1111-1111-1111-111111111111";
const runId = "22222222-2222-2222-2222-222222222222";

function body(messages: unknown[]): unknown {
  return {
    threadId,
    runId,
    state: {},
    tools: [],
    context: [],
    forwardedProps: {},
    messages,
  };
}

describe("parseRunInput", () => {
  test("keeps only user messages and counts dropped non-user", () => {
    const parsed = parseRunInput(
      body([
        { id: "u1", role: "user", content: "hello" },
        { id: "a1", role: "assistant", content: "hi" },
        { id: "u2", role: "user", content: [{ type: "text", text: "again" }] },
      ]),
    );

    expect(parsed.userMessages).toEqual([
      { id: "u1", text: "hello" },
      { id: "u2", text: "again" },
    ]);
    expect(parsed.droppedNonUser).toBe(1);
  });

  test("dedups repeated user ids within one request", () => {
    const parsed = parseRunInput(
      body([
        { id: "u1", role: "user", content: "first" },
        { id: "u1", role: "user", content: "second" },
      ]),
    );

    expect(parsed.userMessages).toEqual([{ id: "u1", text: "first" }]);
  });

  test("validates voice provenance on the latest user turn and refuses voiced approval answers", () => {
    const packet = body([
      { id: "old", role: "user", content: "Old turn" },
      { id: "new", role: "user", content: "Xin chào" },
      { id: "ignored", role: "assistant", content: "Ignored" },
    ]) as object;
    const voiced = { ...packet, forwardedProps: { runConfig: { voice: true } } };
    expect(parseRunInput(voiced).userMessages).toEqual([
      { id: "old", text: "Old turn" }, { id: "new", text: "Xin chào", voice: true },
    ]);
    expect(() => parseRunInput({ ...packet, forwardedProps: { runConfig: { voice: "true" } } })).toThrow("invalid voice turn flag");
    expect(() => parseRunInput({ ...voiced, resume: [
      { interruptId: runId, status: "resolved", payload: { approved: true } },
    ] })).toThrow("voice turns cannot answer approvals");
  });

  test("rejects a non-uuid threadId", () => {
    expect(() =>
      parseRunInput({
        threadId: "not-a-uuid",
        runId,
        messages: [],
      }),
    ).toThrow(RunInputError);
  });

  test("accepts IDs beside voice for a file-only turn and refuses client file metadata", () => {
    const artifactId = crypto.randomUUID();
    const packet = body([{ id: "attached", role: "user", content: "" }]) as object;
    const turn = (artifactIds: unknown) => ({ ...packet, forwardedProps: { runConfig: { voice: true, artifactIds } } });
    expect(parseRunInput(turn([artifactId.toUpperCase()]))).toMatchObject({
      artifactIds: [artifactId], userMessages: [{ id: "attached", text: "", voice: true }],
    });
    expect(() => parseRunInput(turn([{ artifactId, name: "notes.txt" }]))).toThrow("not_found");
    expect(() => parseRunInput(turn([artifactId, artifactId]))).toThrow("invalid attachment list");
  });

  test("rejects a malformed body", () => {
    expect(() => parseRunInput({ hello: "world" })).toThrow(RunInputError);
  });

  test("legacy binary input keeps surrounding text and never interprets its handle as a URL", () => {
    expect(parseRunInput(body([{ id: "legacy", role: "user", content: [
      { type: "text", text: "before" },
      { type: "binary", mimeType: "image/png", id: "provider-file" },
      { type: "text", text: "after" },
    ] }])).userMessages).toEqual([{ id: "legacy", text: "beforeafter" }]);
  });

  test("only the declared 1.0 submission may omit legacy tool and context arrays", () => {
    expect(() => parseRunInput({ threadId, runId, messages: [] })).toThrow(RunInputError);
    expect(parseRunInput({ threadId, runId, messages: [], protocolVersion: "1.0" }).userMessages).toEqual([]);
  });

  describe("resume", () => {
    const withResume = (resume: unknown) => ({ ...(body([]) as object), resume });
    const id = "33333333-3333-4333-8333-333333333333";

    test("absent or empty is no answer", () => {
      expect(parseRunInput(body([])).resume).toBeNull();
      expect(parseRunInput(withResume([])).resume).toBeNull();
    });

    test("approved, rejected (with a reason) and cancelled; entry metadata is dropped", () => {
      const parsed = parseRunInput(
        withResume([
          { interruptId: "a", status: "resolved", payload: { approved: true } },
          { interruptId: "b", status: "resolved", payload: { approved: false, reason: "Không phải bây giờ" }, metadata: { x: 1 } },
          { interruptId: id, status: "cancelled" },
        ]),
      );

      expect(parsed.resume).toEqual([
        { interruptId: "a", answer: "approved", entry: { interruptId: "a", status: "resolved", payload: { approved: true } } },
        {
          interruptId: "b",
          answer: "rejected",
          entry: { interruptId: "b", status: "resolved", payload: { approved: false, reason: "Không phải bây giờ" } },
        },
        { interruptId: id, answer: "cancelled", entry: { interruptId: id, status: "cancelled" } },
      ]);
    });

    test.each([
      ["no payload", { interruptId: "a", status: "resolved" }],
      ["approved is not a boolean", { interruptId: "a", status: "resolved", payload: { approved: "yes" } }],
      ["an extra key (args never come from the client)", { interruptId: "a", status: "resolved", payload: { approved: true, editedArgs: {} } }],
      ["a reason over 500", { interruptId: "a", status: "resolved", payload: { approved: false, reason: "x".repeat(501) } }],
      ["a cancelled answer with a payload", { interruptId: "a", status: "cancelled", payload: { approved: false } }],
    ])("refuses %s", (_label, entry) => {
      expect(() => parseRunInput(withResume([entry]))).toThrow(RunInputError);
    });

    test("refuses an interrupt answered twice, whatever the case of its id", () => {
      const answer = { status: "resolved", payload: { approved: true } };
      expect(() =>
        parseRunInput(withResume([{ interruptId: id, ...answer }, { interruptId: id.toUpperCase(), ...answer }])),
      ).toThrow(RunInputError);
    });
  });
});
