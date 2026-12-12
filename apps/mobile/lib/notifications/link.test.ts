import { expect, test } from "vitest";
import { notificationThread } from "./link";

const threadId = "11111111-1111-4111-8111-111111111111";
const registration = "22222222-2222-4222-8222-222222222222";

test("opens a notification only for the signed-in device registration", () => {
  expect(notificationThread({ threadId }, registration, registration)).toBe(threadId);
  expect(notificationThread({ threadId }, registration, null)).toBeUndefined();
  expect(notificationThread({ threadId }, registration, threadId)).toBeUndefined();
  expect(notificationThread({ threadId, url: "ownbot://settings" }, registration, registration)).toBeUndefined();
});
