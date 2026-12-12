import { expect, test } from "vitest";
import { contextCompactionWarning } from "@ownbot/contracts";
import { contextGrew, failedRotation, newContextState, observeContext } from "./context-compaction.ts";

test("only rotate providers with a current sample at or above 80 percent are marked", () => {
  const state = newContextState("opencode", null, "first");
  expect(observeContext(state, null, true)).toMatchObject({ usage: null, pending: false });
  expect(observeContext(state, { usedTokens: 7_999, contextWindow: 10_000 }, true).pending).toBe(false);
  expect(observeContext(state, { usedTokens: 8_000, contextWindow: 10_000 }, true).pending).toBe(true);
  expect(observeContext(state, { usedTokens: 9_000, contextWindow: 10_000 }, false).pending).toBe(false);
  expect(observeContext({ ...state, pending: true }, null, true).pending).toBe(false);
});

test.each([{ window: 10_000, growth: 1_024 }, { window: 50_000, growth: 2_500 }])(
  "requires $growth tokens of growth for a $window token window",
  ({ window, growth }) => {
    const state = { ...newContextState("opencode", null, "first"), lastAttemptTokens: window * 0.8 };
    const within = observeContext(state, { usedTokens: state.lastAttemptTokens + growth - 1, contextWindow: window }, true);
    expect(contextGrew(within)).toBe(false);
    expect(within.pending).toBe(false);
    expect(observeContext(state, { usedTokens: state.lastAttemptTokens + growth, contextWindow: window }, true).pending).toBe(true);
  },
);

test("two consecutive results at 70 percent or above pause automatic rotation", () => {
  const state = { ...newContextState("opencode", null, "first"), awaitingResult: true };
  expect(observeContext(state, null, true).awaitingResult).toBe(true);
  const first = observeContext(state, { usedTokens: 7_000, contextWindow: 10_000 }, true);
  expect(first).toMatchObject({ lastAttemptTokens: 7_000, ineffective: 1, pending: false });
  const second = observeContext({ ...first, awaitingResult: true }, { usedTokens: 8_000, contextWindow: 10_000 }, true);
  expect(contextCompactionWarning(second)).toBe("ineffective");
  expect(observeContext(second, { usedTokens: 9_500, contextWindow: 10_000 }, true).pending).toBe(false);
  const clear = observeContext({ ...first, awaitingResult: true }, { usedTokens: 6_999, contextWindow: 10_000 }, true);
  expect(clear.ineffective).toBe(0);
});

test("two failed rotations pause automatic rotation after growth between attempts", () => {
  const state = newContextState("opencode", null, "first");
  const first = failedRotation(observeContext(state, { usedTokens: 8_000, contextWindow: 10_000 }, true));
  expect(contextCompactionWarning(first)).toBeNull();
  expect(first.pending).toBe(false);
  const grown = observeContext(first, { usedTokens: 9_050, contextWindow: 10_000 }, true);
  expect(grown.pending).toBe(true);
  const second = failedRotation(grown);
  expect(contextCompactionWarning(second)).toBe("failed");
  expect(observeContext(second, { usedTokens: 11_000, contextWindow: 10_000 }, true).pending).toBe(false);
});
