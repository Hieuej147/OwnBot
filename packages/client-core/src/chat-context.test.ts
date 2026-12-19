import { expect, test } from "vitest";
import { canClearChatContext, contextCompactionOptions, contextMarkersByMessage } from "./chat-context.ts";

test("compaction uses the web threshold and respects support, approvals and busy state", () => {
  const context = { supported: true, awaitingApproval: false, usage: { usedTokens: 19, contextWindow: 100 } };
  expect(contextCompactionOptions(context, false)).toMatchObject({ lowUsage: true, canCompact: false });
  const threshold = { ...context, usage: { usedTokens: 20, contextWindow: 100 } };
  expect(contextCompactionOptions(threshold, false)).toMatchObject({ lowUsage: false, canCompact: true });
  expect(contextCompactionOptions(threshold, true).canCompact).toBe(false);
  expect(contextCompactionOptions({ ...threshold, awaitingApproval: true }, false).canCompact).toBe(false);
  expect(contextCompactionOptions({ ...threshold, supported: false }, false).canCompact).toBe(false);
  expect(contextCompactionOptions({ ...threshold, usage: null }, false).canCompact).toBe(true);
});

test("clear is available in the idle main chat", () => {
  expect(canClearChatContext(true, false)).toBe(true);
  expect(canClearChatContext(true, true)).toBe(false);
  expect(canClearChatContext(false, false)).toBe(false);
});

test("compaction markers follow folded message parents and stay in event order", () => {
  const first = { seq: 10, trigger: "auto", afterMessageId: "tool" } as const;
  const second = { seq: 11, trigger: "manual", afterMessageId: "a" } as const;
  const beforeAll = { seq: 12, trigger: "manual", afterMessageId: null } as const;
  const shown = [{ id: "a" }, { id: "b" }];
  const stored = [{ id: "reasoning", parentId: "a" }, { id: "tool", parentId: "reasoning" }];
  expect(contextMarkersByMessage([first, second, beforeAll], shown, stored)).toEqual(new Map<string | null, unknown>([
    ["a", [first, second]], [null, [beforeAll]],
  ]));
});
