import { expect, test } from "vitest";
import { filesToDelete } from "./budget";

const entry = (name: string, size: number, usedAt: number) => ({ name, size, usedAt });

test("removes the oldest files until the new one fits", () => {
  const entries = [entry("newer", 40, 3), entry("oldest", 30, 1), entry("old", 30, 2)];
  expect(filesToDelete(entries, 10, 120)).toEqual([]);
  expect(filesToDelete(entries, 21, 120).map(({ name }) => name)).toEqual(["oldest"]);
  expect(filesToDelete(entries, 60, 120).map(({ name }) => name)).toEqual(["oldest", "old"]);
  expect(filesToDelete(entries, 200, 120)).toHaveLength(3);
});
