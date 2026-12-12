import { expect, test } from "vitest";
import type { PendingChatQueueItem } from "@ownbot/contracts";
import { queueHeading } from "./chat-queue";

const item = (status: PendingChatQueueItem["status"]): PendingChatQueueItem => ({ id: crypto.randomUUID(), text: "more", status, reason: null });

test("the queue heading says what happens next: steering into this turn, or a run after it", () => {
  expect(queueHeading([item("steering")], false)).toEqual({ title: "Steering", detail: "Goes into the bot's current turn." });
  expect(queueHeading([item("queued")], false)).toEqual({ title: "Queued", detail: "Runs when the bot finishes." });
  expect(queueHeading([item("steering"), item("queued")], false)).toEqual({ title: "Queued", detail: "Runs when the bot finishes." });
  expect(queueHeading([item("queued")], true)).toEqual({ title: "Queued", detail: "Waiting for approval." });
});
