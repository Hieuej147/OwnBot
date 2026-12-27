import { expect, test } from "vitest";
import { AGENT_NAMED_KEY, OPENCODE_GO_KEY, agentKeyEnvironment } from "./sandbox.ts";

test("a provider key sets its variable, a Pi key only an allowed variable it names, and a malformed key nothing", () => {
  expect(agentKeyEnvironment("ANTHROPIC_API_KEY", " sk-ant-1\n")).toEqual({ ANTHROPIC_API_KEY: "sk-ant-1" });
  expect(agentKeyEnvironment(AGENT_NAMED_KEY, "DEEPSEEK_API_KEY=sk-deep")).toEqual({ DEEPSEEK_API_KEY: "sk-deep" });
  expect(agentKeyEnvironment(AGENT_NAMED_KEY, "PATH=/tmp")).toEqual({});
  expect(agentKeyEnvironment("COPILOT_GITHUB_TOKEN", "fixture-github-token")).toEqual({ COPILOT_GITHUB_TOKEN: "fixture-github-token" });
  expect(agentKeyEnvironment("COPILOT_GITHUB_TOKEN", "OPENAI_API_KEY=fixture-openai-key")).toEqual({});
  expect(agentKeyEnvironment("ANTHROPIC_API_KEY", "a\0b")).toEqual({});
  expect(agentKeyEnvironment("ANTHROPIC_API_KEY", "x".repeat(4097))).toEqual({});
  expect(agentKeyEnvironment("ANTHROPIC_API_KEY", "   ")).toEqual({});
});

test("an OpenCode Go key goes only in the opencode-go provider of OpenCode's config, never in OPENCODE_API_KEY", () => {
  const env = agentKeyEnvironment(OPENCODE_GO_KEY, "go-key-1");
  expect(Object.keys(env)).toEqual(["OPENCODE_CONFIG_CONTENT"]);
  expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!)).toEqual({ provider: { "opencode-go": { options: { apiKey: "go-key-1" } } } });
});
