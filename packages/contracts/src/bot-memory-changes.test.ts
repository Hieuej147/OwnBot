import { expect, test } from "vitest";
import { type MemoryState, applyMemoryChanges } from "./bot-memory-changes.ts";
import { ESSENTIAL_MEMORY_BUDGET_BYTES } from "./bot-memories.ts";

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const memory = (n: number, fields: Partial<MemoryState> = {}): MemoryState => ({
  id: id(n), text: `Fact ${n}`, inclusion: "essential", site: null, userControlled: false, version: 1000 + n, ...fields,
});

test("a new memory is essential while the budget allows, then searchable; one text once, ignoring case", () => {
  const long = (n: number) => `${n}${"ữ".repeat(499)}`;
  const adds = [0, 1, 2, 3, 4, 5].map((n) => ({ action: "add" as const, memoryId: id(100 + n), text: long(n) }));
  const result = applyMemoryChanges([], [...adds, { action: "add", memoryId: id(200), text: "  Likes tea " }, { action: "add", memoryId: id(201), text: "LIKES TEA" }], 64);
  expect(result.memories.map((entry) => entry.inclusion)).toEqual(["essential", "essential", "essential", "essential", "essential", "searchable", "essential"]);
  // The sixth long one does not fit; a short one still fits in what is left.
  expect(result.memories.at(-1)).toMatchObject({ text: "Likes tea", userControlled: false, version: null });
  expect(result.statuses.slice(-2)).toEqual(["applied", "duplicate"]);
  expect(result.changes.map((change) => change.action)).toEqual(Array(7).fill("added"));
});

test("an explicit searchable stays searchable; the limit refuses a new memory", () => {
  const full = applyMemoryChanges([memory(1), memory(2)], [
    { action: "add", memoryId: id(10), text: "Over the limit" },
  ], 2);
  expect(full.statuses).toEqual(["limit"]);
  expect(full.changes).toEqual([]);
  const searchable = applyMemoryChanges([], [{ action: "add", memoryId: id(10), text: "Uses pnpm", inclusion: "searchable", site: "example.com" }], 16);
  expect(searchable.memories).toEqual([expect.objectContaining({ inclusion: "searchable", site: "example.com" })]);
});

test("the person's memory, a missing one, and one the person changed since are left alone", () => {
  const stored = [memory(1, { userControlled: true }), memory(2)];
  const result = applyMemoryChanges(stored, [
    { action: "edit", memoryId: id(1), baseVersion: 1001, text: "Mine now" },
    { action: "forget", memoryId: id(1), baseVersion: 1001 },
    { action: "forget", memoryId: id(9), baseVersion: null },
    { action: "edit", memoryId: id(2), baseVersion: 999, text: "Over a newer edit" },
  ], 64);
  expect(result.statuses).toEqual(["user_controlled", "user_controlled", "not_found", "changed"]);
  expect(result.memories).toEqual(stored);
  expect(result.changes).toEqual([]);
});

test("the net change: edits merge, a memory added then forgotten in one turn is no change", () => {
  const result = applyMemoryChanges([memory(1), memory(2), memory(3)], [
    { action: "edit", memoryId: id(1), baseVersion: 1001, text: "First edit" },
    { action: "edit", memoryId: id(1), baseVersion: 1001, text: "Second edit", inclusion: "searchable" },
    { action: "add", memoryId: id(10), text: "Short-lived" },
    { action: "edit", memoryId: id(10), baseVersion: null, text: "Short-lived, edited" },
    { action: "forget", memoryId: id(10), baseVersion: null },
    { action: "add", memoryId: id(11), text: "Kept" },
    { action: "edit", memoryId: id(11), baseVersion: null, text: "Kept, edited" },
    { action: "edit", memoryId: id(2), baseVersion: 1002, text: "Edited then forgotten" },
    { action: "forget", memoryId: id(2), baseVersion: 1002 },
    { action: "edit", memoryId: id(3), baseVersion: 1003, text: "Fact 1" },
  ], 64);
  expect(result.statuses).toEqual(["applied", "applied", "applied", "applied", "applied", "applied", "applied", "applied", "applied", "applied"]);
  expect(result.changes).toEqual([
    { action: "updated", memoryId: id(1), text: "Second edit" },
    { action: "added", memoryId: id(11), text: "Kept, edited" },
    { action: "forgotten", memoryId: id(2), text: "Edited then forgotten" },
    { action: "updated", memoryId: id(3), text: "Fact 1" },
  ]);
  expect([...result.added]).toEqual([id(11)]);
  expect([...result.edited]).toEqual([id(1), id(3)]);
  expect([...result.forgotten]).toEqual([id(2)]);
  expect(result.memories.find((entry) => entry.id === id(1))).toMatchObject({ text: "Second edit", inclusion: "searchable" });
});

test("an edit to essential beyond the budget is searchable; an edit to a text another memory has is a duplicate", () => {
  // Leaves less room than the 200-character edit needs.
  const bigText = "x".repeat(ESSENTIAL_MEMORY_BUDGET_BYTES - 150);
  const big = memory(1, { text: bigText });
  const result = applyMemoryChanges([big, memory(2, { inclusion: "searchable", text: "Small" })], [
    { action: "edit", memoryId: id(2), baseVersion: 1002, inclusion: "essential", text: "y".repeat(200) },
    { action: "edit", memoryId: id(2), baseVersion: 1002, text: bigText.toUpperCase() },
  ], 64);
  expect(result.statuses).toEqual(["applied", "duplicate"]);
  expect(result.memories[1]).toMatchObject({ inclusion: "searchable", text: "y".repeat(200) });
});
