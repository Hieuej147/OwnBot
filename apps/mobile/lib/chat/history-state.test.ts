import { expect, test, vi } from "vitest";
import type { ThreadHistoryResponse } from "@ownbot/contracts";
import { chatReady, createHistoryImport } from "./history-state";

test("enables a loaded chat immediately on resume and skips identical history imports", () => {
  const initial = new AbortController();
  const resumed = new AbortController();
  const importHistory = createHistoryImport();
  const apply = vi.fn();
  const history: ThreadHistoryResponse = { headId: null, messages: [] };

  expect(chatReady(initial.signal, false, false)).toBe(false);
  expect(importHistory(history, apply)).toBe(true);
  initial.abort();
  expect(chatReady(initial.signal, true, false)).toBe(false);
  expect(chatReady(resumed.signal, true, false)).toBe(true);
  expect(chatReady(resumed.signal, true, true)).toBe(false);
  expect(importHistory({ ...history, messages: [] }, apply)).toBe(false);
  expect(apply).toHaveBeenCalledOnce();
});

test("imports a changed message with the same ID once", () => {
  const history: ThreadHistoryResponse = { headId: "reply", messages: [{
    id: "reply", parentId: null, content: "First", role: "assistant",
    reactions: [], createdAt: "2026-12-22T12:00:00Z",
  }] };
  const next = { ...history, messages: [{ ...history.messages[0]!, content: "Edited" }] };
  const apply = vi.fn();
  const importHistory = createHistoryImport();
  importHistory(history, apply);
  expect(importHistory(next, apply)).toBe(true);
  expect(importHistory(next, apply)).toBe(false);
  expect(apply).toHaveBeenCalledTimes(2);
});
