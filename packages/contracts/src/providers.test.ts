import { expect, test } from "vitest";
import { defaultProviderNativeToolMode, ProviderIdSchema } from "./providers.ts";

test("Claude defaults to native tools and every other provider defaults to OwnBot tools", () => {
  for (const provider of ProviderIdSchema.options) {
    expect(defaultProviderNativeToolMode(provider)).toBe(provider === "claude" ? "native_on" : "ownbot_only");
  }
});
