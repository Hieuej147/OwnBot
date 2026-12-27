import { expect, test } from "vitest";
import { timedItemsByMessage } from "./tasks.ts";

const timestamp = (minute: number) => new Date(Date.UTC(2026, 10, 26, 10, minute));
const item = (minute: number) => ({ createdAt: timestamp(minute).toISOString() });
const shown = [
  { id: "first", createdAt: timestamp(5) },
  { id: "second", createdAt: timestamp(15) },
  { id: "third", createdAt: timestamp(15) },
];

test("anchors timed items to the last shown message at or before their timestamp", () => {
  const before = item(0);
  const between = item(10);
  const equal = item(15);
  const after = item(20);
  expect([...timedItemsByMessage([before, between, equal, after], shown)]).toEqual([
    [null, [before]], ["first", [between]], ["third", [equal, after]],
  ]);
});

test("returns no groups for empty items and uses the null anchor when no messages are shown", () => {
  expect(timedItemsByMessage([], shown)).toEqual(new Map());
  const entry = item(10);
  expect(timedItemsByMessage([entry], [])).toEqual(new Map([[null, [entry]]]));
});
