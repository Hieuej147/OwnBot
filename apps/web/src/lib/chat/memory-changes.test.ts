import { expect, test } from "vitest";
import type { ThreadHistoryResponse } from "@ownbot/contracts";
import { memoryChangesByMessage, memoryChangesSummary } from "./memory-changes";

const RUN = "20000000-0000-4000-8000-000000000001";
const OTHER = "20000000-0000-4000-8000-000000000002";
const message = (id: string, runId: string | null, role: "user" | "assistant", content: string): ThreadHistoryResponse["messages"][number] =>
  ({ id, parentId: null, runId, role, content, createdAt: "2026-11-29T00:00:00.000Z", reactions: [] });
const added = { action: "added" as const, memoryId: "30000000-0000-4000-8000-000000000001", text: "Likes tea" };
const forgotten = { action: "forgotten" as const, memoryId: "30000000-0000-4000-8000-000000000002", text: "Uses vim" };

test("the changes show under the turn's last answer with text, never under the person's message or another turn", () => {
  const messages = [
    message("u1", null, "user", "remember tea"),
    message("a1", RUN, "assistant", "Saving."),
    message("a2", RUN, "assistant", ""),
    message("a3", RUN, "assistant", "Done."),
    message("a4", RUN, "assistant", ""),
    message("b1", OTHER, "assistant", "Other turn"),
  ];
  const byMessage = memoryChangesByMessage({ messages, memoryChanges: [{ seq: 4, createdAt: "2026-11-29T00:00:00.000Z", runId: RUN, changes: [added, forgotten] }] });
  expect([...byMessage]).toEqual([["a3", [added, forgotten]]]);
});

test("a turn with only tool messages uses its last message; a turn whose messages are gone shows nothing", () => {
  const messages = [message("a1", RUN, "assistant", ""), message("a2", RUN, "assistant", "")];
  const memoryChanges = [
    { seq: 1, createdAt: "2026-11-29T00:00:00.000Z", runId: RUN, changes: [added] },
    { seq: 2, createdAt: "2026-11-29T00:00:00.000Z", runId: OTHER, changes: [forgotten] },
  ];
  expect([...memoryChangesByMessage({ messages, memoryChanges })]).toEqual([["a2", [added]]]);
  expect(memoryChangesByMessage({ messages }).size).toBe(0);
});

test("the summary counts each kind of change", () => {
  expect(memoryChangesSummary([added])).toBe("Memory changed: 1 remembered");
  expect(memoryChangesSummary([added, added, { ...added, action: "updated" }, forgotten])).toBe("Memory changed: 2 remembered, 1 updated, 1 forgotten");
});

test("a review uses its own line under the last reviewed answer", () => {
  const history = {
    messages: [message("a1", RUN, "assistant", "Done.")],
    memoryChanges: [
      { seq: 1, createdAt: "2026-11-29T00:00:00.000Z", runId: RUN, changes: [added] },
      { seq: 2, createdAt: "2026-11-29T00:00:00.000Z", runId: RUN, origin: "review" as const, changes: [forgotten] },
    ],
  };
  expect(memoryChangesByMessage(history).get("a1")).toEqual([added]);
  expect(memoryChangesByMessage(history, "review").get("a1")).toEqual([forgotten]);
  expect(memoryChangesSummary([forgotten], "review")).toBe("Memory changed (review): 1 forgotten");
});
