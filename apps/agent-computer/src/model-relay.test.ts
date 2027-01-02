import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { openModelRelay, providerGatewayLaunch } from "./model-relay.ts";
import { AgentStdioInputSchema } from "../../../packages/contracts/src/sandbox.ts";

function get(url: string, ca: string, servername?: string) {
  return new Promise<number>((resolve, reject) => {
    const req = request(url, { ca, ...(servername ? { servername } : {}) }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    req.once("error", reject).end();
  });
}

test("the Codex relay serves loopback HTTPS that only its own CA trusts", async () => {
  const relay = await openModelRelay(async () => {}, { tls: true });
  try {
    expect(relay.url).toMatch(/^https:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}$/);
    expect(relay.ca).toContain("BEGIN CERTIFICATE");
    const origin = relay.url.slice(0, relay.url.lastIndexOf("/"));
    // Requests outside the session's nonce are still refused, now over TLS.
    expect(await get(origin + "/elsewhere", relay.ca!)).toBe(404);
    await expect(get(origin + "/", relay.ca!, "example.com")).rejects.toMatchObject({ code: "ERR_TLS_CERT_ALTNAME_INVALID" });
    // The system trust store does not know the relay CA.
    await expect(new Promise((resolve, reject) => {
      request(origin + "/", (response) => resolve(response.statusCode)).once("error", reject).end();
    })).rejects.toBeInstanceOf(Error);
  } finally {
    relay.close();
  }
});

test.each(["owner_subscription", "personal_gateway"] as const)("Codex %s uses placeholder ChatGPT auth and the loopback TLS relay", async (mode) => {
  const home = await mkdtemp(join(tmpdir(), "ownbot-relay-home-"));
  try {
    const relay = { url: "https://127.0.0.1:4443/nonce", nonce: "nonce", ca: "-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----\n" };
    const launch = await providerGatewayLaunch("codex", mode, home, relay);
    expect(launch.env.OPENAI_API_KEY).toBeUndefined();
    expect(JSON.parse(await readFile(join(home, "auth.json"), "utf8"))).toMatchObject({
      auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { refresh_token: expect.stringContaining("placeholder") },
    });
    expect(launch.args).toContain(`chatgpt_base_url="https://127.0.0.1:4443/nonce/backend-api/"`);
    expect(await readFile(launch.env.CODEX_CA_CERTIFICATE!, "utf8")).toBe(relay.ca);
    expect(launch.args).toContain(`shell_environment_policy.exclude=["CODEX_CA_CERTIFICATE","CODEX_REFRESH_TOKEN_URL_OVERRIDE","OPENAI_API_KEY"]`);
    // The gateway rewrites the placeholder account in JSON bodies, and the relay forwards no content-encoding.
    expect(launch.args).toContain("features.enable_request_compression=false");
    const claude = await providerGatewayLaunch("claude", mode, home, { url: "http://127.0.0.1:1/n", nonce: "n" });
    expect(claude.env).not.toHaveProperty("CODEX_CA_CERTIFICATE");
    // Subscription mode makes the CLI read the plan usage headers and report its session and weekly limits.
    expect(claude.env).toMatchObject({ ANTHROPIC_BASE_URL: "http://127.0.0.1:1/n", CLAUDE_CODE_OAUTH_TOKEN: "n" });
    expect(claude.env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
    // The proxy denies Anthropic hosts to gateway computers, so WebFetch must not look domains up there first.
    expect(claude.args).toEqual(["--settings", JSON.stringify({ skipWebFetchPreflight: true })]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

const relay = { url: "http://127.0.0.1:1234/relay", nonce: "fixture-placeholder" };

test.each(["owner_api_key", "shared"] as const)("Copilot %s launches OpenAI BYOK with a loopback endpoint and a placeholder", async (mode) => {
  const launch = await providerGatewayLaunch("copilot", mode, "/unused-fixture-home", relay);
  expect(launch.args).toEqual(["--disable-builtin-mcps"]);
  expect(launch.env).toMatchObject({
    COPILOT_PROVIDER_BASE_URL: relay.url + "/v1", COPILOT_PROVIDER_TYPE: "openai",
    COPILOT_PROVIDER_WIRE_API: "responses", COPILOT_PROVIDER_API_KEY: relay.nonce, COPILOT_MODEL: "gpt-5.4-mini",
  });
  expect(launch.env).not.toHaveProperty("COPILOT_GITHUB_TOKEN");
});

test.each(["owner_api_key", "shared"] as const)("Antigravity %s launches Gemini ACP with a loopback endpoint and a placeholder", async (mode) => {
  const home = await mkdtemp(join(tmpdir(), "ownbot-gemini-relay-test-"));
  try {
    const launch = await providerGatewayLaunch("antigravity", mode, home, relay);
    expect(launch.args).toEqual([]);
    expect(launch.env).toMatchObject({ GEMINI_API_KEY: relay.nonce, GOOGLE_GEMINI_BASE_URL: relay.url });
    expect(JSON.parse(await readFile(join(home, "antigravity-acp/settings.json"), "utf8"))).toEqual({
      modelProvider: "gemini", auth: { type: "gemini-api-key" },
    });
    expect(launch.env).not.toHaveProperty("GOOGLE_APPLICATION_CREDENTIALS");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test.each(["owner_subscription", "owner_api_key", "personal_gateway"] as const)("Kimi %s launches with a loopback provider and a local placeholder", async (mode) => {
  const home = await mkdtemp(join(tmpdir(), "ownbot-kimi-relay-test-"));
  const launch = await providerGatewayLaunch("kimi", mode, home, relay);
  try {
    const directory = launch.env.KIMI_SHARE_DIR!;
    expect(directory).toBe(join(home, ".kimi"));
    expect(launch.env).toMatchObject({ KIMI_BASE_URL: relay.url + "/v1", KIMI_API_KEY: relay.nonce });
    const config = await readFile(join(directory, "config.toml"), "utf8");
    expect(config).toContain('base_url = "http://127.0.0.1:1/v1"');
    expect(config).toContain('api_key = "ownbot-placeholder"');
    expect(config).not.toMatch(/oauth|auth\.kimi\.com/);
    expect(JSON.parse(await readFile(join(directory, "credentials/kimi-code.json"), "utf8"))).toMatchObject({
      access_token: "ownbot-placeholder", refresh_token: "",
    });
    const metadata = join(directory, "kimi.json");
    await writeFile(metadata, '{"work_dirs":[]}');
    const next = await providerGatewayLaunch("kimi", mode, home, { url: "http://127.0.0.1:5678/next", nonce: "next-placeholder" });
    expect(next.env.KIMI_BASE_URL).toBe("http://127.0.0.1:5678/next/v1");
    expect(await readFile(metadata, "utf8")).toBe('{"work_dirs":[]}');
    expect(await readFile(join(directory, "config.toml"), "utf8")).toBe(config);
    expect(launch.args).toEqual([]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test.each(["owner_subscription", "owner_api_key", "personal_gateway"] as const)("Vibe %s launches with a loopback API base and a placeholder key", async (mode) => {
  const launch = await providerGatewayLaunch("mistral", mode, "/unused-fixture-home", relay);
  expect(launch.args).toEqual([]);
  expect(launch.env.MISTRAL_API_KEY).toBe(relay.nonce);
  expect(JSON.parse(launch.env.VIBE_PROVIDERS!)).toEqual([{
    name: "mistral", backend: "mistral", api_style: "openai", api_base: relay.url + "/v1",
    api_key_env_var: "MISTRAL_API_KEY", preserve_api_base: true,
  }]);
});

test("the run's catalog model is the one the Kimi, Vibe and Copilot configs name", async () => {
  const home = await mkdtemp(join(tmpdir(), "ownbot-model-choice-test-"));
  try {
    const kimi = await providerGatewayLaunch("kimi", "owner_subscription", home, relay, { model: "kimi-k2.7-code" });
    const config = await readFile(join(kimi.env.KIMI_SHARE_DIR!, "config.toml"), "utf8");
    // The quoted key keeps a dotted id one table; a bare [models.kimi-k2.7-code] would nest tables.
    expect(config).toContain('default_model = "kimi-k2.7-code"');
    expect(config).toContain('[models."kimi-k2.7-code"]\nprovider = "ownbot"\nmodel = "kimi-k2.7-code"');

    const vibe = await providerGatewayLaunch("mistral", "owner_api_key", home, relay, { model: "devstral-latest" });
    expect(vibe.env.VIBE_ACTIVE_MODEL).toBe("devstral-latest");
    expect(JSON.parse(vibe.env.VIBE_MODELS!)).toEqual([{ name: "devstral-latest", provider: "mistral", alias: "devstral-latest" }]);
    // Vibe's built-in alias already has its model (mistral-vibe-cli-latest), so nothing replaces it.
    const builtIn = await providerGatewayLaunch("mistral", "owner_api_key", home, relay, { model: "mistral-medium-3.5" });
    expect(builtIn.env.VIBE_ACTIVE_MODEL).toBe("mistral-medium-3.5");
    expect(builtIn.env).not.toHaveProperty("VIBE_MODELS");

    const copilot = await providerGatewayLaunch("copilot", "owner_api_key", home, relay, { model: "o4-mini" });
    expect(copilot.env.COPILOT_MODEL).toBe("o4-mini");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("without a run model the Kimi and Vibe configs keep their default model", async () => {
  const home = await mkdtemp(join(tmpdir(), "ownbot-model-default-test-"));
  try {
    const kimi = await providerGatewayLaunch("kimi", "owner_subscription", home, relay);
    expect(await readFile(join(kimi.env.KIMI_SHARE_DIR!, "config.toml"), "utf8")).toContain('[models."kimi-for-coding"]');
    const vibe = await providerGatewayLaunch("mistral", "owner_api_key", home, relay);
    expect(vibe.env.VIBE_ACTIVE_MODEL).toBe("mistral-medium-3.5");
    expect(vibe.env).not.toHaveProperty("VIBE_MODELS");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test.each(["claude", "codex", "opencode"] as const)("shared %s receives a loopback endpoint and placeholder", async (provider) => {
  const settings = JSON.stringify({ permissions: [{ action: "shell", resource: "*", effect: "ask" }] });
  const launch = await providerGatewayLaunch(provider, "shared", "/unused-fixture-home", relay, { opencode: settings });
  if (provider === "claude") {
    expect(launch.env).toMatchObject({ ANTHROPIC_BASE_URL: relay.url, ANTHROPIC_AUTH_TOKEN: relay.nonce });
  } else if (provider === "codex") {
    expect(launch.args).toContain(`model_providers.ownbot_openai_key.base_url="${relay.url}/v1"`);
    expect(launch.env.OPENAI_API_KEY).toBe(relay.nonce);
  } else {
    expect(JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT!)).toMatchObject({
      ...JSON.parse(settings),
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "provider.use", resource: "opencode-go", effect: "allow" },
      ],
      providers: { "opencode-go": { settings: { baseURL: relay.url + "/v1", apiKey: relay.nonce } } },
    });
  }
});

test.each([
  ["pi", "openai"], ["inception", "inception"], ["deepseek", "deepseek"], ["openrouter", "openrouter"],
] as const)("shared %s configures Pi before starting it", async (profile, provider) => {
  const home = await mkdtemp(join(tmpdir(), "ownbot-relay-test-"));
  const launch = await providerGatewayLaunch(profile, "shared", home, relay, { piBackend: profile === "pi" ? "openai" : undefined });
  try {
    expect(JSON.parse(await readFile(join(launch.env.PI_CODING_AGENT_DIR!, "models.json"), "utf8"))).toMatchObject({
      providers: { [provider]: { apiKey: relay.nonce, baseUrl: relay.url + "/v1" } },
    });
    expect(launch.env.PI_CODING_AGENT_DIR).not.toBe(home);
  } finally {
    await launch.cleanup?.();
    await rm(home, { recursive: true, force: true });
  }
});

test("the CLI receives the plan usage headers of a model reply so it can report both limit windows", async () => {
  const quota = {
    "x-codex-primary-used-percent": "37", "x-codex-primary-window-minutes": "300",
    "x-codex-secondary-used-percent": "12", "x-codex-secondary-window-minutes": "10080",
  };
  const relay = await openModelRelay(async (frame) => {
    if (frame.type !== "model_request") return;
    // Frames reach the relay through the stdio input schema, which must accept these headers.
    for (const reply of [
      { type: "model_head", id: frame.id, status: 200, headers: { "content-type": "text/event-stream", ...quota } },
      { type: "model_end", id: frame.id, failed: false },
    ]) {
      const parsed = AgentStdioInputSchema.parse(reply);
      if (parsed.type === "model_head" || parsed.type === "model_end") relay.answer(parsed);
    }
  });
  try {
    const reply = await fetch(`${relay.url}/backend-api/codex/responses`, { method: "POST", body: "{}" });
    expect(reply.status).toBe(200);
    for (const [name, value] of Object.entries(quota)) expect(reply.headers.get(name)).toBe(value);
    await reply.text();
  } finally {
    relay.close();
  }
});

for (const mode of ["personal_gateway", "owner_api_key"] as const) {
  test.each(["pi", "deepseek", "openrouter", "inception", "opencode", "copilot", "antigravity"] as const)(
    `%s uses the Team key relay configuration in ${mode} mode`, async (profile) => {
      const home = await mkdtemp(join(tmpdir(), "ownbot-key-relay-test-"));
      const config = { piBackend: profile === "pi" ? "anthropic" as const : undefined };
      try {
        const shared = await providerGatewayLaunch(profile, "shared", home, relay, config);
        try {
          const launch = await providerGatewayLaunch(profile, mode, home, relay, config);
          try {
            expect(launch.args).toEqual(shared.args);
            const { PI_CODING_AGENT_DIR: directory, ...env } = launch.env;
            const { PI_CODING_AGENT_DIR: sharedDirectory, ...sharedEnv } = shared.env;
            expect(env).toEqual(sharedEnv);
            if (directory && sharedDirectory) {
              expect(await readFile(join(directory, "models.json"), "utf8"))
                .toBe(await readFile(join(sharedDirectory, "models.json"), "utf8"));
            }
          } finally { await launch.cleanup?.(); }
        } finally { await shared.cleanup?.(); }
      } finally { await rm(home, { recursive: true, force: true }); }
    },
  );
}
