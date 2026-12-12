import { describe, expect, test } from "vitest";
import { readTabs, visibleTabs, withoutTab, withTab } from "./thread-tabs";

const store = (value: string | null, fail = false): Storage => ({
  getItem: () => { if (fail) throw new Error("blocked"); return value; },
  setItem: () => {}, removeItem: () => {}, clear: () => {}, key: () => null, length: 0,
});

describe("thread tabs", () => {
  test("a tab opens once, at the end", () => {
    expect(withTab(["a"], "b")).toEqual(["a", "b"]);
    expect(withTab(["a", "b"], "a")).toEqual(["a", "b"]);
  });

  test("closing the open tab shows the next one, else the one before, else none", () => {
    expect(withoutTab(["a", "b", "c"], "b")).toEqual({ tabs: ["a", "c"], next: "c" });
    expect(withoutTab(["a", "b", "c"], "c")).toEqual({ tabs: ["a", "b"], next: "b" });
    expect(withoutTab(["a"], "a")).toEqual({ tabs: [], next: undefined });
    expect(withoutTab(["a"], "x")).toEqual({ tabs: ["a"], next: undefined });
  });

  test("the main chat never has a tab; a chat gone from the list loses its tab, but the open chat keeps one", () => {
    const chatIds = new Set(["main", "a", "c"]);
    expect(visibleTabs({ tabs: ["main", "a", "b"], chatIds, mainId: "main", activeId: "a" })).toEqual(["a"]);
    expect(visibleTabs({ tabs: ["a"], chatIds, mainId: "main", activeId: "fresh" })).toEqual(["a", "fresh"]);
    expect(visibleTabs({ tabs: ["a", "b"], chatIds: undefined, mainId: "main", activeId: "main" })).toEqual(["a", "b"]);
    expect(visibleTabs({ tabs: ["a"], chatIds, mainId: null, activeId: undefined })).toEqual(["a"]);
  });

  test("stored tabs are read per bot; bad or blocked storage reads as no tabs", () => {
    expect(readTabs(store(JSON.stringify({ b1: ["t1", "t1", 3, "t2"], b2: "x" })))).toEqual({ b1: ["t1", "t2"] });
    expect(readTabs(store("{oops"))).toEqual({});
    expect(readTabs(store("[]"))).toEqual({});
    expect(readTabs(store(null, true))).toEqual({});
    expect(readTabs(null)).toEqual({});
  });
});
