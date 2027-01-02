import { expect, test } from "vitest";
import { groupAlertRead, matchesNotificationTarget, notificationTarget, notificationThread, openNotificationTarget, shownTargetChange } from "./link";

const threadId = "11111111-1111-4111-8111-111111111111";
const registration = "22222222-2222-4222-8222-222222222222";
const groupId = "33333333-3333-4333-8333-333333333333";

test("opens a notification only for the signed-in device registration", () => {
  expect(notificationThread({ threadId }, registration, registration)).toEqual({ threadId });
  expect(notificationThread({ threadId }, registration, null)).toBeUndefined();
  expect(notificationThread({ threadId }, registration, threadId)).toBeUndefined();
  expect(notificationThread({ threadId, url: "ownbot://settings" }, registration, registration)).toBeUndefined();
});

test("dismisses an already read group message while preserving alerts for newer messages", () => {
  const position = { seq: 8, readSeq: 5 };
  expect(groupAlertRead(position, 5)).toBe(true);
  expect(groupAlertRead(position, 6)).toBe(false);
  expect(groupAlertRead(position)).toBe(false);
  expect(groupAlertRead({ seq: 8, readSeq: 8 })).toBe(true);
  expect(groupAlertRead({ seq: 0, readSeq: 0 })).toBe(false);
});

test("routes group alerts to the group and rejects malformed group IDs", () => {
  const data = notificationThread({ threadId, groupId, kind: "reply" }, registration, registration);
  expect(notificationTarget(data!)).toEqual({ groupId });
  expect(notificationTarget({ threadId })).toEqual({ threadId });
  expect(notificationThread({ threadId, groupId: "invalid" }, registration, registration)).toBeUndefined();
  expect(openNotificationTarget(`/group/${groupId}`)).toEqual({ groupId });
  expect(openNotificationTarget(`/group/${groupId}/settings`)).toBeUndefined();
  expect(openNotificationTarget(`/chat/${threadId}`)).toEqual({ threadId });
});

test("dismisses all alerts for the open group and only direct alerts for the open chat", () => {
  expect(matchesNotificationTarget({ threadId, groupId }, { groupId })).toBe(true);
  expect(matchesNotificationTarget({ threadId: registration, groupId }, { groupId })).toBe(true);
  expect(matchesNotificationTarget({ threadId, groupId }, { threadId })).toBe(false);
  expect(matchesNotificationTarget({ threadId, groupId }, { groupId: registration })).toBe(false);
  expect(matchesNotificationTarget({ threadId }, { threadId })).toBe(true);
  expect(matchesNotificationTarget({ threadId }, undefined)).toBe(false);
});

test("opens task review and attention alerts in the task screen", () => {
  const taskId = "44444444-4444-4444-8444-444444444444";
  for (const alert of [
    { kind: "task_review", taskStatus: "ready_for_review" },
    { kind: "task_review", taskStatus: "failed" },
    { kind: "waiting" },
  ] as const) {
    const data = notificationThread({ threadId, taskId, ...alert }, registration, registration);
    expect(notificationTarget(data!)).toEqual({ taskId });
    expect(openNotificationTarget(`/tasks/${taskId}`)).toEqual({ taskId });
    expect(matchesNotificationTarget(data!, { taskId })).toBe(true);
    expect(matchesNotificationTarget(data!, { threadId })).toBe(false);
  }
  expect(openNotificationTarget("/tasks/not-an-id")).toBeUndefined();
  expect(notificationThread({ threadId, taskId: "bad", kind: "task_review" }, registration, registration)).toBeUndefined();
});

test("a tapped alert for the screen already shown refreshes that screen", () => {
  const threadId = "00000000-0000-4000-8000-000000000001";
  const groupId = "00000000-0000-4000-8000-000000000002";
  expect(shownTargetChange({ threadId }, { threadId })).toEqual({ topic: "thread", id: threadId });
  expect(shownTargetChange({ groupId }, { groupId })).toEqual({ topic: "channel", id: groupId });
  expect(shownTargetChange({ taskId: threadId }, { taskId: threadId })).toEqual({ topic: "tasks" });
  expect(shownTargetChange({ threadId }, { groupId })).toBeUndefined();
  expect(shownTargetChange({ threadId }, undefined)).toBeUndefined();
});
