import { expect, test } from "vitest";
import { ProviderSettingSchema } from "./provider-settings.ts";

const setting = {
  id: "opencode",
  status: "ready",
  versions: ["2.2.5"],
  version: "2.2.5",
  acceptsKey: true,
  signInOptional: true,
};

test("provider settings accept optional account state and reject invalid values", () => {
  expect(ProviderSettingSchema.parse({ ...setting, signedIn: false })).toMatchObject({ signedIn: false });
  expect(ProviderSettingSchema.parse({ ...setting, signedIn: true })).toMatchObject({ signedIn: true });
  expect(ProviderSettingSchema.safeParse({ ...setting, signedIn: "yes" }).success).toBe(false);
  expect(ProviderSettingSchema.safeParse({ ...setting, signedIn: null }).success).toBe(false);
});
