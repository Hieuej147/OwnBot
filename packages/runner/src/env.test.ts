import { describe, expect, onTestFinished, test, vi } from "vitest";
import { parseComposioSettings, parseEventPipelineConfig, parseMcpSettings, parseRoutineSettings, parseRunLimits, parseSandboxSettings, parseSecretsKey, parseThreadTitleSettings } from "./env.ts";
import { createToolRegistry } from "./tools/governed.ts";

test("Private computers are the default and Team computers require an explicit setting", () => {
  expect(parseSandboxSettings({}).computerMode).toBe("private");
  expect(parseSandboxSettings({ SANDBOX_COMPUTER_MODE: "team" }).computerMode).toBe("team");
  expect(() => parseSandboxSettings({ SANDBOX_COMPUTER_MODE: "unknown" })).toThrow("SANDBOX_COMPUTER_MODE must be private or team");
});

test("routine settings have positive values", () => {
  expect(parseRoutineSettings({})).toEqual({ minIntervalMinutes: 1, maxConcurrent: 8 });
  expect(parseRoutineSettings({ ROUTINE_MIN_INTERVAL_MINUTES: "7", ROUTINE_MAX_CONCURRENT: "3" })).toEqual({ minIntervalMinutes: 7, maxConcurrent: 3 });
  expect(() => parseRoutineSettings({ ROUTINE_MIN_INTERVAL_MINUTES: "0" })).toThrow();
  expect(() => parseRoutineSettings({ ROUTINE_MAX_CONCURRENT: "invalid" })).toThrow();
});
test("legacy web search settings do not affect startup or register a hosted search tool", async () => {
  vi.stubEnv("WEB_SEARCH_PROVIDER", "openai-responses");
  onTestFinished(() => { vi.unstubAllEnvs(); vi.resetModules(); });
  vi.resetModules();
  await expect(import("./env.ts")).resolves.toHaveProperty("env");
  const names = createToolRegistry().map((tool) => tool.name);
  expect(names).not.toContain("web_search");
  expect(names).not.toContain("fetch_url");
});

describe("parseSecretsKey", () => {
  test("a passphrase of 32 characters or more is used as given; blank is unset", () => {
    const exact = "k".repeat(32);
    expect(parseSecretsKey({})).toBeUndefined();
    expect(parseSecretsKey({ OWNBOT_SECRETS_KEY: "  " })).toBeUndefined();
    expect(parseSecretsKey({ OWNBOT_SECRETS_KEY: exact })).toBe(exact);
    expect(parseSecretsKey({ OWNBOT_SECRETS_KEY: ` ${exact} ` })).toBe(` ${exact} `);
  });

  test.each([
    ["31 characters", "short7sentinel7".padEnd(31, "k")],
    ["31 characters inside spaces", `  ${"short7sentinel7".padEnd(31, "k")}  `],
    ["a few characters", "short7sentinel7"],
  ])("%s stop the start, with a clear message that never quotes the value", (_name, value) => {
    const parse = () => parseSecretsKey({ OWNBOT_SECRETS_KEY: value });
    expect(parse).toThrow("OWNBOT_SECRETS_KEY must be at least 32 characters");
    expect(parse).toThrow(/^(?!.*short7sentinel7)/);
  });
});

describe("parseMcpSettings", () => {
  const origin = "https://mcp.example";

  test("unset allows no server", () => {
    const settings = parseMcpSettings({});
    expect(settings.origins.size + settings.privateOrigins.size).toBe(0);
  });

  test("reads origins and private origins", () => {
    const settings = parseMcpSettings({
      MCP_ORIGINS: `${origin},http://127.0.0.1:9000`,
      MCP_PRIVATE_ORIGINS: "http://127.0.0.1:9000",
    });
    expect([...settings.origins]).toEqual([origin, "http://127.0.0.1:9000"]);
    expect([...settings.privateOrigins]).toEqual(["http://127.0.0.1:9000"]);
  });

  test.each([
    ["a malformed origin", { MCP_ORIGINS: "not a url" }, "MCP_ORIGINS"],
    ["an origin with a path", { MCP_ORIGINS: `${origin}/mcp` }, "MCP_ORIGINS"],
    ["a private origin that is not listed", { MCP_PRIVATE_ORIGINS: origin }, "MCP_PRIVATE_ORIGINS"],
  ])("%s stops the start", (_name, source, message) => {
    expect(() => parseMcpSettings(source)).toThrow(message);
  });

  test("a leftover MCP_CREDENTIALS stops the start, points at the secrets API and never quotes its value", () => {
    const source = { MCP_ORIGINS: origin, MCP_CREDENTIALS: JSON.stringify({ [origin]: { header: "X-Key", value: "secret-value" } }) };
    expect(() => parseMcpSettings(source)).toThrow(/^MCP_CREDENTIALS is no longer supported.*POST \/api\/secrets/);
    expect(() => parseMcpSettings(source)).toThrow(/^(?!.*secret-value)/);
    expect(() => parseMcpSettings({ MCP_CREDENTIALS: "not json" })).toThrow("no longer supported");
  });

  test("an empty MCP_CREDENTIALS holds nothing to move and starts", () => {
    expect(parseMcpSettings({ MCP_CREDENTIALS: " " }).origins.size).toBe(0);
  });
});

describe("parseEventPipelineConfig", () => {
  test("defaults: checkpoint 2000 ms, 64 KiB, 512 frames", () => {
    expect(parseEventPipelineConfig({})).toEqual({ checkpointMs: 2000, batchMaxBytes: 65536, batchMaxFrames: 512 });
    expect(parseEventPipelineConfig({ EVENT_CHECKPOINT_MS: "", EVENT_BATCH_MAX_BYTES: " " })).toEqual({
      checkpointMs: 2000,
      batchMaxBytes: 65536,
      batchMaxFrames: 512,
    });
  });

  test("reads the three settings; a checkpoint of 0 writes only with boundaries", () => {
    expect(
      parseEventPipelineConfig({ EVENT_CHECKPOINT_MS: "0", EVENT_BATCH_MAX_BYTES: "1024", EVENT_BATCH_MAX_FRAMES: " 16 " }),
    ).toEqual({ checkpointMs: 0, batchMaxBytes: 1024, batchMaxFrames: 16 });
  });

  test.each([
    ["EVENT_CHECKPOINT_MS", "-1", ">= 0"],
    ["EVENT_CHECKPOINT_MS", "1.5", ">= 0"],
    ["EVENT_CHECKPOINT_MS", "2s", ">= 0"],
    ["EVENT_CHECKPOINT_MS", "1e3", ">= 0"],
    ["EVENT_CHECKPOINT_MS", "99999999999999999999", ">= 0"],
    ["EVENT_BATCH_MAX_BYTES", "0", ">= 1"],
    ["EVENT_BATCH_MAX_BYTES", "64KiB", ">= 1"],
    ["EVENT_BATCH_MAX_FRAMES", "0", ">= 1"],
    ["EVENT_BATCH_MAX_FRAMES", "０", ">= 1"],
  ])("rejects %s=%s", (name, value, bound) => {
    expect(() => parseEventPipelineConfig({ [name]: value })).toThrow(`${name} must be an integer ${bound}, got "${value}"`);
  });
});

describe("parseRunLimits", () => {
  test("defaults to four hours total, thirty minutes idle and ten seconds of grace", () => {
    expect(parseRunLimits({})).toEqual({ maxDurationMs: 14_400_000, idleTimeoutMs: 1_800_000, shutdownGraceMs: 10_000 });
  });

  test("reads explicit limits and allows zero shutdown grace", () => {
    expect(parseRunLimits({ RUN_MAX_DURATION_MS: "600000", RUN_IDLE_TIMEOUT_MS: "1000", SHUTDOWN_GRACE_MS: "0" }))
      .toEqual({ maxDurationMs: 600_000, idleTimeoutMs: 1000, shutdownGraceMs: 0 });
  });

  test.each([
    ["RUN_MAX_DURATION_MS", "999", ">= 1000"],
    ["RUN_MAX_DURATION_MS", "10m", ">= 1000"],
    ["RUN_IDLE_TIMEOUT_MS", "999", ">= 1000"],
    ["RUN_IDLE_TIMEOUT_MS", "30m", ">= 1000"],
    ["SHUTDOWN_GRACE_MS", "-1", ">= 0"],
  ])("rejects %s=%s", (name, value, bound) => {
    expect(() => parseRunLimits({ [name]: value })).toThrow(`${name} must be an integer ${bound}, got "${value}"`);
  });
});

describe("parseThreadTitleSettings", () => {
  test("on by default, with the bot's model", () => {
    expect(parseThreadTitleSettings({})).toEqual({ enabled: true });
    expect(parseThreadTitleSettings({ THREAD_TITLES: "", THREAD_TITLE_MODEL: " " })).toEqual({ enabled: true });
  });

  test("off turns it off; on and a title model are read", () => {
    expect(parseThreadTitleSettings({ THREAD_TITLES: "off" })).toEqual({ enabled: false });
    expect(parseThreadTitleSettings({ THREAD_TITLES: " OFF " })).toEqual({ enabled: false });
    expect(parseThreadTitleSettings({ THREAD_TITLES: "on", THREAD_TITLE_MODEL: " small/model " })).toEqual({
      enabled: true,
      model: "small/model",
    });
  });

  test.each(["false", "0", "no", "disabled"])("rejects THREAD_TITLES=%s", (value) => {
    expect(() => parseThreadTitleSettings({ THREAD_TITLES: value })).toThrow(`THREAD_TITLES must be "on" or "off", got "${value}"`);
  });
});

describe("parseComposioSettings", () => {
  const reconcile = { COMPOSIO_API_KEY: "ak_sentinel_value", COMPOSIO_TOOLKITS: "gmail,github" };
  const on = { ...reconcile, COMPOSIO_CONNECT_MODE: "verifier", COMPOSIO_PUBLIC_ORIGIN: "https://ownbot.example" };

  test("off by default, and blank is unset", () => {
    expect(parseComposioSettings({})).toBeUndefined();
    expect(parseComposioSettings({ COMPOSIO_API_KEY: " ", COMPOSIO_TOOLKITS: "", COMPOSIO_BASE_URL: "", COMPOSIO_PUBLIC_ORIGIN: "", COMPOSIO_CONNECT_MODE: "" })).toBeUndefined();
  });

  test("on with a key and toolkits, reconcile by default with no public origin; the base URL defaults to Composio's", () => {
    const expected = { apiKey: "ak_sentinel_value", baseUrl: "https://backend.composio.dev", toolkits: new Set(["gmail", "github"]), connectMode: "reconcile" };
    expect(parseComposioSettings(reconcile)).toEqual(expected);
    expect(parseComposioSettings({ ...reconcile, COMPOSIO_CONNECT_MODE: "reconcile" })).toEqual(expected);
    expect(parseComposioSettings({ ...reconcile, COMPOSIO_BASE_URL: "http://127.0.0.1:4000" })?.baseUrl).toBe("http://127.0.0.1:4000");
  });

  test.each([
    ["mode unset, no origin", {}, "reconcile"],
    ["mode unset, an origin (a setup from before the mode existed)", { COMPOSIO_PUBLIC_ORIGIN: "https://ownbot.example" }, "verifier"],
    ["reconcile, no origin", { COMPOSIO_CONNECT_MODE: "reconcile" }, "reconcile"],
    ["verifier, an origin", { COMPOSIO_CONNECT_MODE: "verifier", COMPOSIO_PUBLIC_ORIGIN: "https://ownbot.example" }, "verifier"],
  ])("%s → %s", (_name, extra, mode) => {
    expect(parseComposioSettings({ ...reconcile, ...extra })?.connectMode).toBe(mode);
  });

  test.each([
    ["reconcile with an origin", { COMPOSIO_CONNECT_MODE: "reconcile", COMPOSIO_PUBLIC_ORIGIN: "https://ownbot.example" }, "used only with COMPOSIO_CONNECT_MODE=verifier"],
    ["verifier without an origin", { COMPOSIO_CONNECT_MODE: "verifier" }, "COMPOSIO_PUBLIC_ORIGIN is required"],
  ])("%s stops the start", (_name, extra, message) => {
    expect(() => parseComposioSettings({ ...reconcile, ...extra })).toThrow(message);
  });

  test("verifier mode takes the public origin", () => {
    expect(parseComposioSettings(on)).toEqual({
      apiKey: "ak_sentinel_value",
      baseUrl: "https://backend.composio.dev",
      toolkits: new Set(["gmail", "github"]),
      connectMode: "verifier",
      publicOrigin: "https://ownbot.example",
    });
  });

  test.each([
    ["toolkits without a key", { COMPOSIO_TOOLKITS: "gmail" }],
    ["a base URL without a key", { COMPOSIO_BASE_URL: "https://backend.composio.dev" }],
    ["a public origin without a key", { COMPOSIO_PUBLIC_ORIGIN: "https://ownbot.example" }],
    ["a connect mode without a key", { COMPOSIO_CONNECT_MODE: "reconcile" }],
    ["an unknown connect mode", { ...reconcile, COMPOSIO_CONNECT_MODE: "callback" }],
    ["a public origin with an explicit reconcile", { ...reconcile, COMPOSIO_CONNECT_MODE: "reconcile", COMPOSIO_PUBLIC_ORIGIN: "https://ownbot.example" }],
    ["no toolkits", { ...on, COMPOSIO_TOOLKITS: "" }],
    ["verifier without a public origin", { ...on, COMPOSIO_PUBLIC_ORIGIN: "" }],
    ["a key with whitespace", { ...on, COMPOSIO_API_KEY: "ak bad" }],
    ["an upper-case toolkit", { ...on, COMPOSIO_TOOLKITS: "GMAIL" }],
    ["an empty toolkit", { ...on, COMPOSIO_TOOLKITS: "gmail,,github" }],
    ["Composio's own toolkit", { ...on, COMPOSIO_TOOLKITS: "composio" }],
    ["Composio's search toolkit", { ...on, COMPOSIO_TOOLKITS: "composio_search" }],
    ["a toolkit with __", { ...on, COMPOSIO_TOOLKITS: "a__b" }],
    ["an http base URL off loopback", { ...on, COMPOSIO_BASE_URL: "http://backend.composio.dev" }],
    ["a base URL with a path", { ...on, COMPOSIO_BASE_URL: "https://backend.composio.dev/api" }],
    ["a base URL with credentials", { ...on, COMPOSIO_BASE_URL: "https://user:pass@backend.composio.dev" }],
    ["two base URLs", { ...on, COMPOSIO_BASE_URL: "https://a.example,https://b.example" }],
    ["a base URL that is not one", { ...on, COMPOSIO_BASE_URL: "nope" }],
    ["an http public origin", { ...on, COMPOSIO_PUBLIC_ORIGIN: "http://ownbot.example" }],
    ["an http public origin on loopback", { ...on, COMPOSIO_PUBLIC_ORIGIN: "http://localhost:3000" }],
    ["a public origin with a path", { ...on, COMPOSIO_PUBLIC_ORIGIN: "https://ownbot.example/app" }],
  ])("%s stops the start, and the error does not quote the key", (_name, source) => {
    let message = "";
    try {
      parseComposioSettings(source);
    } catch (error) {
      message = String(error);
    }
    expect(message).not.toBe("");
    expect(message).not.toContain("ak_sentinel_value");
  });
});

test("sandbox idle time defaults to 30 minutes and accepts both limits", () => {
  expect(parseSandboxSettings({}).idleMs).toBe(30 * 60_000);
  for (const minutes of [5, 240]) {
    expect(parseSandboxSettings({ SANDBOX_IDLE_MINUTES: String(minutes) }).idleMs).toBe(minutes * 60_000);
  }
});

test.each(["4", "241", "5.5", "invalid"])("rejects SANDBOX_IDLE_MINUTES=%s", (value) => {
  expect(() => parseSandboxSettings({ SANDBOX_IDLE_MINUTES: value }))
    .toThrow("SANDBOX_IDLE_MINUTES must be an integer from 5 to 240");
});
