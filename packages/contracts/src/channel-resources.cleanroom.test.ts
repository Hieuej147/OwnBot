import { expect, test } from "vitest";
import { ChannelTaskResourcesSchema } from "./channel-resources.ts";

test("resource keys use canonical workspace slots and retain legacy host data", () => {
  expect(ChannelTaskResourcesSchema.parse(["none", "workspace:/shared/./archive/../reports", "browser", "workspace:/shared/reports/", "host"]))
    .toEqual(["workspace:/shared/reports", "browser", "host"]);
  expect(ChannelTaskResourcesSchema.parse(["workspace:/../"])).toEqual(["workspace:/"]);
});

test("relative and malformed workspace resources report the invalid item", () => {
  const parsed = ChannelTaskResourcesSchema.safeParse(["browser", "workspace:relative", "workspace:/plans\0draft"]);
  expect(parsed.success).toBe(false);
  if (!parsed.success) expect(parsed.error.issues.map(({ path }) => path)).toEqual([[1], [2]]);
});
