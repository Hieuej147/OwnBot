import { describe, expect, test } from "vitest";
import { ChannelTaskResourcesSchema } from "./channel-resources.ts";
import { ChannelAssignInputSchema } from "./channels.ts";

describe("channel assignment resources", () => {
  test("normalizes paths, drops none, and keeps the first occurrence of each key", () => {
    expect(ChannelTaskResourcesSchema.parse([
      "workspace://workspace/./draft/../output/", "browser", "workspace:/workspace/output", "none", "browser", "host",
      "workspace:/../",
    ])).toEqual(["workspace:/workspace/output", "browser", "host", "workspace:/"]);
    expect(ChannelTaskResourcesSchema.parse(["none"])).toEqual([]);
    expect(ChannelTaskResourcesSchema.parse([])).toEqual([]);
  });

  test.each([
    "Browser", "workspace:", "workspace:relative", "workspace:C:/output", "workspace:/bad\0path", `workspace:/${"x".repeat(4096)}`,
  ])("rejects an invalid key %j", (resource) => {
    expect(ChannelTaskResourcesSchema.safeParse([resource]).success).toBe(false);
  });

  test("limits the input before deduplication and makes declarations optional in the tool", () => {
    const assignment = {
      recipientAgentId: "1e8f3098-16eb-4fb2-b253-440d8203e602",
      task: "Review the draft",
      expectedResult: "Review notes",
      sourceMessageIds: ["1968578a-b2ee-4e5c-aa71-dec3bab8c4ba"],
    };
    expect(ChannelAssignInputSchema.parse(assignment)).toEqual(assignment);
    expect(ChannelAssignInputSchema.parse({ ...assignment, resources: Array(64).fill("browser") }).resources).toEqual(["browser"]);
    expect(ChannelAssignInputSchema.safeParse({ ...assignment, resources: Array(65).fill("browser") }).success).toBe(false);
    expect(ChannelAssignInputSchema.safeParse({ ...assignment, resources: [42] }).success).toBe(false);
  });
});
