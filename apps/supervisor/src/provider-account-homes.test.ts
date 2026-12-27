import { describe, expect, test } from "vitest";
import { SHARED_CLI_PROVIDERS } from "../../../packages/contracts/src/providers.ts";
import { CODEX_KEY_FLAGS } from "../../../packages/contracts/src/sandbox.ts";
import { inspectProviderRelease, PROVIDER_HOME, supportsModelGatewayComputer, supportsTeamLogin } from "./provider-lock.ts";

function release(id: string) {
  const found = inspectProviderRelease(id);
  if (!found) throw new Error(`No pinned release for ${id}`);
  return found;
}

describe("saved CLI accounts", () => {
  test.each([
    // A CLI that looks elsewhere reports a signed-in account of an existing home as signed out.
    ["claude", `CLAUDE_CONFIG_DIR=${PROVIDER_HOME}`],
    ["codex", `CODEX_HOME=${PROVIDER_HOME}`],
    ["grok", `GROK_HOME=${PROVIDER_HOME}`],
    ["mistral", `VIBE_HOME=${PROVIDER_HOME}/.vibe`],
    ["pi", `PI_CODING_AGENT_DIR=${PROVIDER_HOME}/.pi/agent`],
  ])("%s reads its account from the mounted provider home", (id, setting) => {
    expect(release(id).home).toContain(setting);
  });

  test("Cursor counts as signed in by its token file: its status command exits 0 when signed out", () => {
    expect(release("cursor").status).toBeUndefined();
    expect(release("cursor").signedInFile).toBe(`${PROVIDER_HOME}/.config/cursor/auth.json`);
  });

  test.each(["pi", "inception", "deepseek", "openrouter"])("%s needs only its key, so a team computer can use it", (id) => {
    expect(supportsTeamLogin(release(id))).toBe(true);
    // Pi writes an empty auth.json at every start. Only the saved key says that it is connected.
    expect(release(id).signedInFile).toBe(`${PROVIDER_HOME}/.ownbot-api-key`);
  });
});

describe("providers shared with members", () => {
  test.each(SHARED_CLI_PROVIDERS)("%s supports Team keys through a model-gateway computer", (id) => {
    expect(supportsModelGatewayComputer(release(id))).toBe(true);
  });

  test.each(["copilot", "antigravity"])("%s requires the gateway to use a Team key", (id) => {
    expect(supportsTeamLogin(release(id))).toBe(false);
  });

  test("Codex reads the saved key through the provider its key flags select", () => {
    expect(release("codex").key).toBe("OPENAI_API_KEY");
    expect(CODEX_KEY_FLAGS).toContain(`model_providers.ownbot_openai_key.env_key="${release("codex").key}"`);
    // The key provider talks to the API host the release may already reach.
    expect(release("codex").hosts).toContain("api.openai.com");
    expect(CODEX_KEY_FLAGS).toContain('model_providers.ownbot_openai_key.base_url="https://api.openai.com/v1"');
  });
});

describe("sign-in without a browser on the host", () => {
  test("Grok and Cline request a device code, and can reach the server that issues it", () => {
    expect(release("grok").login).toEqual(["--no-auto-update", "login", "--device-auth"]);
    expect(release("grok").hosts).toContain("auth.x.ai");
    expect(release("cline").login).toEqual(["auth", "-p", "cline"]);
    expect(release("cline").hosts).toContain("api.workos.com");
  });

  test("Mistral signs in through its own console", () => {
    expect(release("mistral").acpSignIn).toMatchObject({ methodId: "browser-auth" });
    expect(release("mistral").hosts).toContain("console.mistral.ai");
  });

  test("Cursor prints its link instead of opening a browser", () => {
    expect(release("cursor").loginEnv).toEqual(["NO_OPEN_BROWSER=1"]);
  });
});

test.each([
  ["claude", ["DISABLE_AUTOUPDATER=1", "DISABLE_TELEMETRY=1"]],
  ["cline", ["CLINE_NO_AUTO_UPDATE=1", "DO_NOT_TRACK=1"]],
  ["copilot", ["COPILOT_AUTO_UPDATE=false"]],
  ["grok", ["GROK_DISABLE_AUTOUPDATER=1", "GROK_TELEMETRY_ENABLED=false"]],
  ["pi", ["PI_TELEMETRY=0", "PI_OFFLINE=1", "PI_SKIP_VERSION_CHECK=1"]],
])("%s runs with the update and telemetry switches that its CLI reads", (id, settings) => {
  expect(release(id).home).toEqual(expect.arrayContaining(settings));
});

test("Codex does not trust the settings of the bot's workspace", () => {
  const config = release("codex").isolation.mounts.find(({ file }) => file)?.file?.content;
  expect(config).toContain('[projects."/workspace"]\ntrust_level = "untrusted"\n');
});
