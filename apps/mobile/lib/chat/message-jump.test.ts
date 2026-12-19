import { expect, test } from "vitest";
import { createMessageJump } from "./message-jump";

function fakeList(heights: number[], measured = heights.length) {
  const jump = createMessageJump();
  const viewport = 200;
  let offset = 0;
  return {
    jump, heights, measured,
    drag(to: number) { jump.release(); offset = to; },
    follow() {
      const indices = new Map<string, number>();
      const cells = new Map<string, { y: number; height: number }>();
      let content = 0;
      heights.forEach((height, index) => {
        const key = String(index);
        indices.set(key, index);
        if (index >= this.measured) return;
        cells.set(key, { y: content, height });
        content += height;
      });
      const to = jump.offset({ indices, cells, offset, viewport, content });
      if (to !== undefined) offset = to;
      return to;
    },
  };
}

test("reaches a far target across more than four measurement rounds and settles", () => {
  const list = fakeList(Array<number>(24).fill(100), 4);
  list.jump.select("22");
  for (let measured = 4; measured <= 22; measured += 3) {
    list.measured = measured;
    expect(list.follow()).toBe(measured * 100 - 200);
    expect(list.follow()).toBeUndefined();
  }
  list.measured = 24;
  expect(list.follow()).toBe(2_100);
  expect(list.follow()).toBeUndefined();
});

test("keeps the start of a tall target aligned as adjacent rows and the target grow", () => {
  const list = fakeList([100, 400, 100]);
  list.jump.select("1");
  expect(list.follow()).toBe(300);
  list.heights[0] = 250;
  expect(list.follow()).toBe(450);
  list.heights[1] = 500;
  expect(list.follow()).toBe(550);
  list.heights[2] = 400;
  expect(list.follow()).toBeUndefined();
});

test("dragging releases the current target even if it is selected again", () => {
  const list = fakeList([200, 200, 200]);
  list.jump.select("2");
  expect(list.follow()).toBe(400);
  list.drag(20);
  list.heights[1] = 300;
  list.jump.select(undefined);
  list.jump.select("2");
  expect(list.follow()).toBeUndefined();
});

test("selecting a different target starts a new hold after a release", () => {
  const list = fakeList([200, 200, 200]);
  list.jump.select("2");
  expect(list.follow()).toBe(400);
  list.jump.release();
  expect(list.follow()).toBeUndefined();
  list.jump.select("1");
  expect(list.follow()).toBe(200);
});

test("holds a target that enters the data after the jump is selected", () => {
  const list = fakeList([200, 200]);
  list.jump.select("2");
  expect(list.follow()).toBeUndefined();
  list.heights.push(250);
  expect(list.follow()).toBe(200);
  list.measured++;
  expect(list.follow()).toBe(450);
});
