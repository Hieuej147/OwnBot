import type { Message } from "@ownbot/db";
import { describe, expect, test } from "vitest";
import { branchTo, withoutRuns } from "./run-history.ts";

let clock = 0;
function row(id: string, role: string, parentId: string | null, runId: string | null, content: unknown = { text: id }): Message {
  clock += 1;
  return { id, threadId: "t", role, parentId, runId, content, createdAt: new Date(clock) } as unknown as Message;
}
const call = (id: string) => ({ id, type: "function", function: { name: "rename_thread", arguments: "{}" } });
const ids = (rows: readonly Message[]) => rows.map((message) => message.id);

describe("withoutRuns", () => {
  test("drops the run's assistant messages and the tool messages answering their calls; the head moves to the run's user message", () => {
    const rows = [
      row("u1", "user", null, null),
      row("a1", "assistant", "u1", "r1"),
      row("u2", "user", "a1", null),
      row("a2", "assistant", "u2", "r2", { text: "", toolCalls: [call("c2")] }),
      row("t2", "tool", "a2", "r2", { text: "", toolCallId: "c2", toolContent: "ok" }),
      row("a3", "assistant", "t2", "r2", { text: "đang viết" }),
    ];
    const history = withoutRuns(rows, "a3", new Set(["r2"]));
    expect(ids(history.rows)).toEqual(["u1", "a1", "u2"]);
    expect(history.headId).toBe("u2");
  });

  test("a resumed run keeps its tool message answering the earlier run's call", () => {
    const rows = [
      row("u1", "user", null, null),
      row("a1", "assistant", "u1", "r1", { text: "Tôi sẽ đổi tên.", toolCalls: [call("c1")] }),
      row("t1", "tool", "a1", "r2", { text: "", toolCallId: "c1", toolContent: "renamed" }),
      row("a2", "assistant", "t1", "r2", { text: "Xong" }),
    ];
    const history = withoutRuns(rows, "a2", new Set(["r2"]));
    expect(ids(history.rows)).toEqual(["u1", "a1", "t1"]);
    expect(history.headId).toBe("t1");
  });

  test("drops the running run's reasoning rows too; the head never stops on one", () => {
    const rows = [
      row("u1", "user", null, null),
      row("r0", "reasoning", "u1", "r1", { text: "earlier", truncated: false, interrupted: false, startedAt: 1, endedAt: 2, spanId: "r0" }),
      row("a1", "assistant", "r0", "r1"),
      row("u2", "user", "a1", null),
      row("r2", "reasoning", "u2", "r2", { text: "đang nghĩ", truncated: false, interrupted: true, startedAt: 1, endedAt: 1, spanId: "r2" }),
      row("a2", "assistant", "r2", "r2", { text: "đang viết" }),
    ];
    for (const head of ["a2", "r2"]) {
      const history = withoutRuns(rows, head, new Set(["r2"]));
      expect(ids(history.rows)).toEqual(["u1", "r0", "a1", "u2"]);
      expect(history.headId).toBe("u2");
    }
  });

  test("a message steered into the running turn stays, attached to the history before the run", () => {
    const rows = [
      row("u1", "user", null, null),
      row("a1", "assistant", "u1", "r1"),
      row("u2", "user", "a1", null),
      row("a2", "assistant", "u2", "r2", { text: "đang viết" }),
      row("s1", "user", "a2", "r2", { text: "Thêm phần về ong" }),
      row("a3", "assistant", "s1", "r2", { text: "tiếp tục" }),
    ];
    for (const head of ["s1", "a3"]) {
      const history = withoutRuns(rows, head, new Set(["r2"]));
      expect(ids(history.rows)).toEqual(["u1", "a1", "u2", "s1"]);
      expect(history.headId).toBe("s1");
      expect(history.rows.find((message) => message.id === "s1")?.parentId).toBe("u2");
      expect(ids(branchTo(history.rows, history.headId))).toEqual(["u1", "a1", "u2", "s1"]);
    }
  });

  test("no run: everything stays", () => {
    const rows = [row("u1", "user", null, null), row("a1", "assistant", "u1", "r1")];
    expect(withoutRuns(rows, "a1", new Set())).toEqual({ rows, headId: "a1" });
  });
});

describe("branchTo", () => {
  test("the branch ending at the head, root first; other branches are left out", () => {
    const rows = [
      row("u1", "user", null, null),
      row("a1", "assistant", "u1", "r1"),
      row("a1b", "assistant", "u1", "r1b"),
      row("u2", "user", "a1b", null),
    ];
    expect(ids(branchTo(rows, "u2"))).toEqual(["u1", "a1b", "u2"]);
    expect(branchTo(rows, null)).toEqual([]);
  });
});
