import { expect, test } from "vitest";
import { DEFAULT_PROVIDER_NATIVE_TOOL_MODE } from "./providers.ts";

test("members get the provider's native tools until the owner turns them off", () => {
  expect(DEFAULT_PROVIDER_NATIVE_TOOL_MODE).toBe("native_on");
});
