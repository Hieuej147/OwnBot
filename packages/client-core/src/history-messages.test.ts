import { describe, expect, test } from "vitest";
import { rowToThreadMessage, toThreadMessages } from "./history-messages.js";

describe("history message conversion", () => {
  test("system content stays literal and keeps the stored timestamp", () => {
    const createdAt = new Date("2026-11-11T10:00:00.000Z");
    expect(rowToThreadMessage({ id: "system", role: "system", content: "<b>Chào</b>\ntext", createdAt })).toEqual({
      id: "system", role: "system", createdAt,
      content: [{ type: "text", text: "<b>Chào</b>\ntext" }], metadata: { custom: {} },
    });
  });

  test("the same persisted page can be converted repeatedly without changing it", () => {
    const rows = [{ id: "u", role: "user" as const, parentId: null, content: "Hello", createdAt: "2026-11-11T10:00:00.000Z", reactions: [] }];
    const saved = structuredClone(rows);
    const first = toThreadMessages(rows, "u");
    expect(toThreadMessages(rows, "u")).toEqual(first);
    expect(rows).toEqual(saved);
    expect(first.headId).toBe("u");
    expect(first.messages.map((entry) => [entry.message.id, entry.parentId])).toEqual([["u", null]]);
  });

  test("keeps the posted draft card on its assistant message when restoring history", () => {
    const id = crypto.randomUUID();
    const teachDraft = {
      botId: crypto.randomUUID(), sessionId: id, truncated: false,
      draft: { name: "export", description: "Export orders", whenToUse: "On request", source: "teach_task" as const,
        steps: ["Click Export"], inputs: ["Reporting month"], checks: [], askFirst: [] },
    };
    const result = toThreadMessages([{
      id, role: "assistant", parentId: null, content: teachDraft.draft.description, teachDraft,
      createdAt: "2026-12-10T00:00:00Z", reactions: [],
    }], id);
    expect(result.headId).toBe(id);
    expect(result.messages[0]?.message.metadata.custom).toEqual({ teachDraft });
  });

  test("a stored plan opens its assistant message as the same part a live plan makes", () => {
    const id = crypto.randomUUID();
    const plan = { steps: [{ title: "Thu thập số liệu", status: "completed" as const }, { title: "Viết báo cáo", status: "in_progress" as const }] };
    const result = toThreadMessages([{ id, role: "assistant", parentId: null, content: "Đang viết.", plan, createdAt: "2026-12-17T00:00:00Z", reactions: [] }], id);
    expect(result.messages[0]?.message.content).toEqual([
      { type: "data", name: "agui-activity/PLAN", data: plan },
      { type: "text", text: "Đang viết." },
    ]);
  });
});
