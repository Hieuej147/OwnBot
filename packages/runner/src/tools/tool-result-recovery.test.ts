import { expect, test } from "vitest";
import {
  TOOL_RESULT_BAD_OFFSET, TOOL_RESULT_PAGE_MAX_BYTES, TOOL_RESULT_UNAVAILABLE, ToolResultBudget, ToolResultRecovery, parseToolResultRetention, type ToolResultPage,
} from "./tool-result-recovery.ts";

const idOf = (notice: string | undefined) => /id "([\w-]+)"/.exec(notice ?? "")?.[1];

test("pages a kept result back whole, without splitting characters, in bounded pages", () => {
  const store = new ToolResultRecovery();
  const text = `{"rows":"${"Tiếng Việt 📝 \"trích\" \\ ".repeat(6000)}"}`;
  const id = idOf(store.keep(text))!;
  let offset: number | undefined = 0;
  let joined = "";
  while (offset !== undefined) {
    const page = store.read({ id, offset }) as ToolResultPage;
    expect(page).toMatchObject({ untrusted: true, offset });
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(TOOL_RESULT_PAGE_MAX_BYTES);
    expect(page.text).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
    joined += page.text;
    offset = page.nextOffset;
  }
  expect(joined).toBe(text);
});

test("refuses unknown IDs, IDs of another run, and offsets outside the text or inside a character", () => {
  const store = new ToolResultRecovery();
  const other = new ToolResultRecovery();
  const id = idOf(store.keep("📝".repeat(10)))!;
  expect(store.read({ id: "missing" })).toEqual({ error: TOOL_RESULT_UNAVAILABLE });
  expect(other.read({ id })).toEqual({ error: TOOL_RESULT_UNAVAILABLE });
  for (const offset of [-1, 1, 20, 21, 0.5]) expect(store.read({ id, offset })).toEqual({ error: TOOL_RESULT_BAD_OFFSET });
  expect(store.read({ id, offset: 2 })).toEqual({ untrusted: true, text: "📝".repeat(9), offset: 2 });
});

test("keeps nothing past the result and run limits", () => {
  const store = new ToolResultRecovery({ resultMaxBytes: 4, runMaxBytes: 10 }, new ToolResultBudget(100));
  expect(store.keep("12345")).toBeUndefined();
  expect(store.keep("1234")).toBeDefined();
  expect(store.keep("1234")).toBeDefined();
  expect(store.keep("1234")).toBeUndefined();
  expect(store.keep("12")).toBeDefined();
});

test("the default limits keep 16 MiB a result, 32 MiB a run and 256 MiB a process", () => {
  expect(parseToolResultRetention({})).toEqual({ resultMaxBytes: 16 * 1024 * 1024, runMaxBytes: 32 * 1024 * 1024, processMaxBytes: 256 * 1024 * 1024 });
  expect(parseToolResultRetention({ TOOL_RESULT_KEEP_MAX_BYTES: "10", TOOL_RESULT_RUN_MAX_BYTES: "20", TOOL_RESULT_PROCESS_MAX_BYTES: "40" }))
    .toEqual({ resultMaxBytes: 10, runMaxBytes: 20, processMaxBytes: 40 });
  expect(() => parseToolResultRetention({ TOOL_RESULT_KEEP_MAX_BYTES: "30", TOOL_RESULT_RUN_MAX_BYTES: "20" })).toThrow(/TOOL_RESULT/);
  expect(() => parseToolResultRetention({ TOOL_RESULT_PROCESS_MAX_BYTES: "x" })).toThrow(/TOOL_RESULT_PROCESS_MAX_BYTES/);
});

test("the process budget drops the oldest results of other runs first, and their reads say unavailable", () => {
  const limits = { resultMaxBytes: 4, runMaxBytes: 100 };
  const budget = new ToolResultBudget(10);
  const first = new ToolResultRecovery(limits, budget);
  const second = new ToolResultRecovery(limits, budget);
  const old = idOf(first.keep("aaaa"))!;
  const mine = idOf(second.keep("bbbb"))!;
  const newer = idOf(first.keep("cc"))!;
  // 10 bytes used. Second needs 4 more: the oldest result of another run goes first.
  const next = idOf(second.keep("dddd"))!;
  expect(first.read({ id: old })).toEqual({ error: TOOL_RESULT_UNAVAILABLE });
  expect(first.read({ id: newer })).toMatchObject({ text: "cc" });
  expect(second.read({ id: mine })).toMatchObject({ text: "bbbb" });
  expect(second.read({ id: next })).toMatchObject({ text: "dddd" });
  expect(budget.usedBytes).toBe(10);
  // With no other run left to drop, a run drops its own oldest result.
  const solo = new ToolResultBudget(8);
  const alone = new ToolResultRecovery(limits, solo);
  const a = idOf(alone.keep("aaaa"))!;
  alone.keep("bbbb");
  alone.keep("cccc");
  expect(alone.read({ id: a })).toEqual({ error: TOOL_RESULT_UNAVAILABLE });
  expect(solo.usedBytes).toBe(8);
});

test("a result larger than the whole budget is not kept", () => {
  const store = new ToolResultRecovery({ resultMaxBytes: 50, runMaxBytes: 50 }, new ToolResultBudget(10));
  expect(store.keep("x".repeat(11))).toBeUndefined();
});
