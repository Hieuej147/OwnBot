import { describe, expect, test, vi } from "vitest";
import { asksFromSubagent, createApprovalBatch, isAgentApproval } from "./approval-batch";

describe("approval batch (approvals asked from inside a subagent)", () => {
  test("sends a single open approval immediately with the approved flag", async () => {
    const batch = createApprovalBatch();
    const submit = vi.fn(async () => {});
    expect(await batch.answer({ open: [{ id: "i1" }], interruptId: "i1", approved: true, submit })).toBe("sent");
    expect(submit).toHaveBeenCalledWith([{ interruptId: "i1", status: "resolved", payload: { approved: true } }]);
    expect(batch.noted("i1")).toBeUndefined();
  });

  test("several open: answers wait until the last, then all are sent together in the run's order", async () => {
    const batch = createApprovalBatch();
    const submit = vi.fn(async () => {});
    const open = [{ id: "i1" }, { id: "i2" }];
    expect(await batch.answer({ open, interruptId: "i2", approved: false, submit })).toBe("waiting");
    expect(batch.noted("i2")).toBe(false);
    expect(submit).not.toHaveBeenCalled();
    expect(await batch.answer({ open, interruptId: "i1", approved: true, submit })).toBe("sent");
    expect(submit).toHaveBeenCalledWith([
      { interruptId: "i1", status: "resolved", payload: { approved: true } },
      { interruptId: "i2", status: "resolved", payload: { approved: false } },
    ]);
  });

  test("a failed send: the last answer can be given again, the earlier ones stay noted", async () => {
    const batch = createApprovalBatch();
    const open = [{ id: "i1" }, { id: "i2" }];
    await batch.answer({ open, interruptId: "i1", approved: true, submit: async () => {} });
    await expect(batch.answer({ open, interruptId: "i2", approved: true, submit: async () => Promise.reject(new Error("offline")) })).rejects.toThrow("offline");
    expect(batch.noted("i1")).toBe(true);
    expect(batch.noted("i2")).toBeUndefined();
    const submit = vi.fn(async () => {});
    expect(await batch.answer({ open, interruptId: "i2", approved: false, submit })).toBe("sent");
    expect(submit).toHaveBeenCalledTimes(1);
  });

  test("asksFromSubagent and isAgentApproval read OwnBot's interrupt metadata only", () => {
    const remote = { metadata: { ownbot: { kind: "remote_approval", subagentRunId: "tools:sub-1" } } };
    expect(asksFromSubagent(remote)).toBe(true);
    expect(isAgentApproval(remote)).toBe(true);
    expect(asksFromSubagent({ metadata: { ownbot: { kind: "approval_required" } } })).toBe(false);
    expect(isAgentApproval({ metadata: { ownbot: { kind: "approval_required" } } })).toBe(false);
    expect(asksFromSubagent({ metadata: { remote: { subagentRunId: "x" } } })).toBe(false);
    expect(isAgentApproval({})).toBe(false);
  });
});
