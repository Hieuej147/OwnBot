import { expect, test } from "vitest";
import { pinPlan, reorderPlan, rollbackRoster } from "./roster";
const bots = [
  { id: "pinned", pinned: true, position: 5 },
  { id: "first", pinned: false, position: 0 },
  { id: "a", pinned: false, position: 10 },
  { id: "b", pinned: false, position: 20 },
  { id: "c", pinned: false, position: 30 },
].map((bot) => ({ ...bot, name: bot.id }));
const ids = (rows: readonly { id: string }[]) => rows.map((row) => row.id);
test("pinning follows server order: pinned bots first, then by position", () => {
  const result = pinPlan(bots, "b");
  expect(ids(result.bots)).toEqual(["pinned", "b", "first", "a", "c"]);
  expect(result.patches).toEqual([{ id: "b", pinned: true }]);
  expect(ids(pinPlan(result.bots, "b").bots)).toEqual(ids(bots));
  expect(bots[3]?.pinned).toBe(false);
});
test("creation time breaks position ties exactly as on the server", () => {
  const rows = [{ ...bots[3]!, position: 0, createdAt: "2025-02-01" }, { ...bots[2]!, position: 0, createdAt: "2025-01-01" }, { ...bots[0]!, position: 0, createdAt: "2025-03-01" }];
  expect(ids(pinPlan(rows, "pinned").bots)).toEqual(["a", "b", "pinned"]);
});
test("move down, move up and dragging share one position plan", () => {
  const down = reorderPlan(bots, "a", "c");
  expect(ids(down.bots)).toEqual(["pinned", "first", "b", "c", "a"]);
  expect(down.patches).toEqual([{ id: "b", position: 1 }, { id: "c", position: 2 }, { id: "a", position: 3 }]);
  expect(ids(reorderPlan(down.bots, "a", "b").bots)).toEqual(ids(bots));
});
test("any bot can move, including the oldest, but not across pin groups", () => {
  expect(ids(reorderPlan(bots, "first", "a").bots)).toEqual(["pinned", "a", "first", "b", "c"]);
  for (const [source, target] of [["a", "pinned"], ["missing", "a"], ["a", "a"]]) expect(reorderPlan(bots, source!, target!).patches).toEqual([]);
});
test("rollback restores order and roster fields without losing unrelated edits", () => {
  const optimistic = pinPlan(bots, "b").bots;
  const current = optimistic.map((bot) => ({ ...bot, name: bot.id === "a" ? "Renamed" : bot.id }));
  const result = rollbackRoster(current, bots, optimistic);
  expect(ids(result)).toEqual(ids(bots));
  expect(result.find((bot) => bot.id === "b")?.pinned).toBe(false);
  expect(result.find((bot) => bot.id === "a")?.name).toBe("Renamed");
  expect(ids(rollbackRoster(current.filter((bot) => bot.id !== "c"), bots, optimistic))).not.toContain("c");
});
