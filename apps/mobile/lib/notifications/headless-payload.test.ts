import { expect, test } from "vitest";
import { genericPushBody, parseAndroidHeadlessPush } from "./headless-payload";

const push = {
  threadId: "11111111-1111-4111-8111-111111111111",
  registrationId: "22222222-2222-4222-8222-222222222222",
  groupId: "33333333-3333-4333-8333-333333333333",
  kind: "reply",
  unreadCount: 0,
};
const native = (data: unknown) => ({ notification: null, data: { dataString: JSON.stringify(data) } });

test("decodes the Android task envelope and preserves a zero badge count", () => {
  expect(parseAndroidHeadlessPush(native(push))).toEqual(push);
});

test("ignores visible pushes, tap events, malformed JSON and unrecognized fields", () => {
  for (const payload of [null, { actionIdentifier: "default" }, { ...native(push), notification: {} },
    { notification: null, data: { dataString: "{" } }, native({ ...push, title: "Private" }), native({ ...push, kind: undefined }),
    native({ ...push, registrationId: undefined }), native({ ...push, unreadCount: -1 })]) {
    expect(parseAndroidHeadlessPush(payload)).toBeUndefined();
  }
});

test("uses fixed fallback text for each kind", () => {
  expect(genericPushBody("reply")).toBe("There is an update in your chat");
  expect(genericPushBody("waiting")).toBe("A bot needs your answer");
  expect(genericPushBody("routine")).toBe("A bot routine ended");
  expect(genericPushBody("task_review", "ready_for_review")).toBe("A task is ready for review");
  expect(genericPushBody("task_review", "failed")).toBe("A task run failed");
});
