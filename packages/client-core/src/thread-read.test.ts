import { expect, test } from "vitest";
import { threadReadObservation, type ThreadReadVisit } from "./thread-read.ts";

function observe(visit: ThreadReadVisit, seq: number, displayed = true, manualUnreadSeq = 0, unread = true) {
  return threadReadObservation(visit, { seq, manualUnreadSeq, unread }, displayed);
}

test("reordered history cannot send an earlier or already requested position", () => {
  const newest = observe({}, 12);
  expect(newest.request).toBe(12);
  expect(observe(newest.visit, 7).request).toBeUndefined();
  expect(observe(newest.visit, 12).request).toBeUndefined();
  expect(observe(newest.visit, 13).request).toBe(13);
});

test("acknowledging an older reply on a second device leaves its newer reply eligible", () => {
  const firstDevice = observe({}, 3);
  const secondDevice = observe({}, 9, false);
  expect(firstDevice.request).toBe(3);
  expect(observe(secondDevice.visit, 3, true, 0, false).request).toBeUndefined();
  expect(observe(secondDevice.visit, 9).request).toBe(9);
});

test("background, offscreen, or offline history sends nothing until a live snapshot is displayed", () => {
  const background = observe({}, 8, false);
  expect(background.request).toBeUndefined();
  expect(threadReadObservation(background.visit, undefined, true).request).toBeUndefined();
  const opened = observe(background.visit, 8);
  expect(opened.request).toBe(8);
  expect(observe(opened.visit, 8).request).toBeUndefined();
});

test("manually marking an open chat unread suppresses reads until another visit", () => {
  const opened = observe({}, 4);
  const marked = observe(opened.visit, 7, true, 7);
  expect(marked.request).toBeUndefined();
  expect(observe(marked.visit, 9, true, 7).request).toBeUndefined();
  expect(observe({ suppressed: true }, 7, true, 7).request).toBeUndefined();
  expect(observe({}, 9, true, 7).request).toBe(9);
});

test("a stale unread snapshot at an already read position is ignored", () => {
  const read = observe({}, 5, true, 0, false);
  expect(observe(read.visit, 5).request).toBeUndefined();
});
