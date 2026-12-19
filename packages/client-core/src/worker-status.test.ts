import { expect, test } from "vitest";
import { workerWaitingNotice } from "./worker-status.ts";

test("shows drain reasons for queued messages ahead of worker readiness", () => {
  expect(workerWaitingNotice({ ready: false, queued: 1, draining: "update" }))
    .toBe("OwnBot is about to update. Your message runs right after.");
  expect(workerWaitingNotice({ ready: true, queued: 1, draining: "backup" }))
    .toBe("OwnBot is making a backup. Your message runs right after.");
  expect(workerWaitingNotice({ ready: true, queued: 0, draining: "update" })).toBeUndefined();
});

test("older hosts can report that no worker is ready without a drain reason", () => {
  expect(workerWaitingNotice({ ready: false, queued: 1 }))
    .toBe("Waiting for a worker… Your message runs as soon as one is online.");
  expect(workerWaitingNotice({ ready: true, queued: 1 })).toBeUndefined();
  expect(workerWaitingNotice()).toBeUndefined();
});
