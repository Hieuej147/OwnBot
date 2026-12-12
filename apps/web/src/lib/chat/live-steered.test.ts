import { expect, test } from "vitest";
import { clearLiveSteered, liveSteered, noteSteeredFrame, subscribeLiveSteered } from "./live-steered";

const botMessage = { deliveryId: crypto.randomUUID(), senderBotId: crypto.randomUUID(), senderName: "Lead", expectsReply: false, sourceThreadId: crypto.randomUUID() };

test("keeps a run's steered teammate messages until that run is cleared", () => {
  const threadId = crypto.randomUUID();
  let changes = 0;
  const unsubscribe = subscribeLiveSteered(() => { changes += 1; });
  const frame = { type: "CUSTOM", name: "ownbot.steered", value: { messageId: "m1", deliveryId: botMessage.deliveryId, text: "Use the new config", botMessage } };
  noteSteeredFrame(threadId, "run-1", frame);
  // A replayed frame (a resumed stream) is not shown twice; other frames are ignored.
  noteSteeredFrame(threadId, "run-1", frame);
  noteSteeredFrame(threadId, "run-1", { type: "CUSTOM", name: "other", value: frame.value });
  noteSteeredFrame(threadId, "run-1", { type: "CUSTOM", name: "ownbot.steered", value: { messageId: "m2" } });
  expect(liveSteered(threadId)).toEqual([{ messageId: "m1", runId: "run-1", text: "Use the new config", botMessage }]);
  expect(changes).toBe(1);

  clearLiveSteered(threadId, "run-2");
  expect(liveSteered(threadId)).toHaveLength(1);
  clearLiveSteered(threadId, "run-1");
  expect(liveSteered(threadId)).toEqual([]);
  expect(changes).toBe(2);
  unsubscribe();
});

test("accepts a person steer frame without bot message metadata", () => {
  const threadId = crypto.randomUUID();
  const messageId = crypto.randomUUID();
  noteSteeredFrame(threadId, "run", {
    type: "CUSTOM", name: "ownbot.steered", value: { messageId, steerId: messageId, text: "Use the new config" },
  });
  expect(liveSteered(threadId)).toEqual([{ runId: "run", messageId, text: "Use the new config" }]);
  clearLiveSteered(threadId, "run");
});
