import { expect, test } from "vitest";
import { AllowToolBodySchema } from "./approvals.ts";
import { PolicyRuleMatchSchema, RUN_AGENT_TOOL } from "./policy.ts";

const providerTool = { provider: "opencode", providerTool: "webfetch" };
const interruptId = "3fdb98cb-e617-488d-8b5a-a80ca3c203a1";

test("the named provider tool rule keeps an exact qualifier in requests and stored matches", () => {
  const request = { tool: RUN_AGENT_TOOL, interruptId, providerTool };
  const match = { tools: [RUN_AGENT_TOOL], providerTool };
  expect(AllowToolBodySchema.parse(request)).toEqual(request);
  expect(PolicyRuleMatchSchema.parse(match)).toEqual(match);
  expect(AllowToolBodySchema.parse({ tool: "rename_thread" })).toEqual({ tool: "rename_thread" });
});

test.each([
  undefined, { provider: "opencode" }, { providerTool: "webfetch" },
  { provider: "opencode", providerTool: " " }, { provider: "invalid", providerTool: "webfetch" },
  { provider: "opencode", providerTool: RUN_AGENT_TOOL },
])("a provider allow request rejects an incomplete or invalid qualifier %j", (qualifier) => {
  expect(AllowToolBodySchema.safeParse({ tool: RUN_AGENT_TOOL, providerTool: qualifier, interruptId }).success).toBe(false);
});

test("a qualifier is tied to a pending approval and one provider action", () => {
  expect(AllowToolBodySchema.safeParse({ tool: RUN_AGENT_TOOL, providerTool }).success).toBe(false);
  expect(AllowToolBodySchema.safeParse({ tool: "rename_thread", providerTool, interruptId }).success).toBe(false);
  expect(PolicyRuleMatchSchema.safeParse({ tools: [RUN_AGENT_TOOL, "rename_thread"], providerTool }).success).toBe(false);
});
