import { expect, test } from "vitest";
import { RUN_AGENT_TOOL } from "@ownbot/contracts";
import { alwaysAllowRule } from "./approval-rules.ts";

const qualifier = { provider: "opencode", providerTool: "webfetch" };
const call = { name: RUN_AGENT_TOOL, arguments: "{}" };

test("Always allow carries the named provider tool and requires its interrupt", () => {
  const expected = { tool: RUN_AGENT_TOOL, providerTool: qualifier, withInterrupt: true };
  expect(alwaysAllowRule({ ...call, ...qualifier }, {})).toMatchObject(expected);
  expect(alwaysAllowRule({ ...call, arguments: JSON.stringify(qualifier) }, {})).toMatchObject(expected);
});

test.each([
  {}, { provider: "opencode" }, { providerTool: "webfetch" }, { provider: "opencode", providerTool: " " },
])("Always allow hides unnamed provider calls with metadata %j", (identity) => {
  expect(alwaysAllowRule({ ...call, ...identity }, {})).toBeUndefined();
});

test("Always allow hides named provider tools for hand-offs and remote-agent approvals", () => {
  expect(alwaysAllowRule({ ...call, ...qualifier }, { handOff: true })).toBeUndefined();
  expect(alwaysAllowRule({ ...call, ...qualifier }, { remoteApproval: true })).toBeUndefined();
});
