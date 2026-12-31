import { expect, test } from "vitest";
import {
  TOOL_RESULT_BAD_OFFSET, TOOL_RESULT_PAGE_MAX_BYTES, TOOL_RESULT_UNAVAILABLE, ToolResultRecovery, type ToolResultPage,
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
  const store = new ToolResultRecovery();
  const mib = (count: number) => "x".repeat(count * 1024 * 1024);
  expect(store.keep(`${mib(64)}x`)).toBeUndefined();
  const block = mib(60);
  expect(store.keep(block)).toBeDefined();
  expect(store.keep(block)).toBeDefined();
  expect(store.keep(block)).toBeUndefined();
  expect(store.keep(mib(8))).toBeDefined();
});
