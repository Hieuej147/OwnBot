import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { ProviderModelsSchema } from "../../../packages/contracts/src/provider-settings.ts";

const run = promisify(execFile);
const helper = fileURLToPath(new URL("./list-models.ts", import.meta.url));
const fake = fileURLToPath(new URL("./fixtures/list-models-cli.mjs", import.meta.url));
const discover = (protocol: string, scenario = protocol, env: Record<string, string> = {}) => run(process.execPath, [
  "--disable-warning=ExperimentalWarning", helper, protocol, process.execPath, fake, scenario,
], { env, timeout: 4000 });

test.each([
  ["claude", {}, [
    { id: "claude-sonnet-test", name: "Sonnet", efforts: ["low", "xhigh"], isDefault: true },
    { id: "haiku", name: "Haiku", efforts: [] },
  ]],
  ["codex", {}, [
    { id: "actual-model", name: "Actual", efforts: ["none", "high"], defaultEffort: "high", isDefault: true },
    { id: "small", name: "Small", efforts: [] },
  ]],
  ["acp", { OWNBOT_AGENT_PROVIDER: "mistral" }, [
    { id: "local", name: "local", efforts: ["none"], defaultEffort: "none", isDefault: true },
    { id: "large", name: "large", efforts: ["xhigh"], defaultEffort: "xhigh", isDefault: false },
  ]],
  ["pi", { OWNBOT_PI_PROVIDER: "openrouter" }, [
    { id: "openrouter/some/local", name: "Local", efforts: ["none", "low"], defaultEffort: "none", isDefault: true },
    { id: "openrouter/some/large", name: "Large", efforts: ["high"], isDefault: false },
  ]],
  ["muse", {}, [
    { id: "full", name: "Full", efforts: ["none", "xhigh"], defaultEffort: "none", isDefault: true },
    { id: "legacy", name: "Legacy", efforts: [] },
  ]],
] as const)("%s returns a single sanitized model catalog", async (protocol, env, models) => {
  const result = await discover(protocol, protocol, env);
  expect(result.stderr).toBe("");
  expect(result.stdout.trim().split("\n")).toHaveLength(1);
  expect(result.stdout).not.toContain("sensitive-token");
  expect(ProviderModelsSchema.parse(JSON.parse(result.stdout))).toEqual({ models });
});

test("a repeated Codex pagination cursor fails without forwarding provider output", async () => {
  await expect(discover("codex", "loop")).rejects.toMatchObject({ code: 1, stdout: "", stderr: "" });
});
