import { expect, test } from "vitest";
import { MobilePushDataSchema, MobilePushDeliverySchema, MobilePushSettingsPatchSchema, MobilePushSettingsSchema } from "./notifications.ts";

test("notification settings require booleans and at least one known type to update", () => {
  const settings = { messages: true, attention: false, routines: true };
  expect(MobilePushSettingsSchema.parse(settings)).toEqual(settings);
  expect(MobilePushSettingsSchema.safeParse({ messages: true }).success).toBe(false);
  expect(MobilePushSettingsPatchSchema.parse({ attention: false })).toEqual({ attention: false });
  for (const invalid of [{}, { attention: "false" }, { routines: null }, { messages: true, unknown: false }]) {
    expect(MobilePushSettingsPatchSchema.safeParse(invalid).success).toBe(false);
  }
});

test("delivery capability requires an explicit boolean", () => {
  expect(MobilePushDeliverySchema.parse({ androidHeadless: true })).toEqual({ androidHeadless: true });
  expect(MobilePushDeliverySchema.parse({ androidHeadless: false })).toEqual({ androidHeadless: false });
  for (const body of [{}, { androidHeadless: "true" }, { androidHeadless: true, platform: "ios" }]) {
    expect(MobilePushDeliverySchema.safeParse(body).success).toBe(false);
  }
});

test("push data accepts legacy thread links and the new IDs, kind and count", () => {
  const threadId = "11111111-1111-4111-8111-111111111111";
  const groupId = "22222222-2222-4222-8222-222222222222";
  const data = { threadId, groupId, kind: "routine", unreadCount: 2 };
  expect(MobilePushDataSchema.parse({ threadId })).toEqual({ threadId });
  expect(MobilePushDataSchema.parse(data)).toEqual(data);
  for (const patch of [{ kind: "unknown" }, { groupId: "not-a-uuid" }, { unreadCount: -1 }, { text: "private" }, { avatar: "private" }]) {
    expect(MobilePushDataSchema.safeParse({ ...data, ...patch }).success).toBe(false);
  }
});
