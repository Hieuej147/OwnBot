import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { expect, test } from "vitest";
import { DockerSandboxProvider, PROVIDER_SESSIONS } from "@ownbot/adapters";
import type { ActionPermit, ProviderEvent, SandboxContext } from "@ownbot/adapter-kit";
import { COPILOT_GATEWAY_MODEL, KIMI_GATEWAY_MODEL } from "@ownbot/contracts";
import { openModelGateway } from "@ownbot/runner/executor/model-gateway.ts";
import { openProviderProcess } from "@ownbot/runner/executor/provider-process.ts";
import { createModelGateway } from "../../../apps/model-gateway/src/gateway.ts";
import { ownerCredentials, personalCredentials } from "../../../apps/model-gateway/src/credentials.ts";
import { createComputerService } from "../../../apps/supervisor/src/computers.ts";
import { createDockerEngine } from "../../../apps/supervisor/src/docker-engine.ts";
import { emptySkillSnapshot } from "../../../apps/supervisor/src/skills.ts";
import { inspectProviderRelease, providerVolumeLabels, providerVolumeNames } from "../../../apps/supervisor/src/provider-lock.ts";
import { createSupervisorApp } from "../../../apps/supervisor/src/server.ts";
import { DEFAULT_LIMITS, LABEL, cliStateVolume, resourceNames, runtimeProfile } from "../../../apps/supervisor/src/spec.ts";
import { dockerTestRuntime } from "./docker-test-runtime.ts";

const image = process.env.SANDBOX_TEST_IMAGE ?? "";
const proxyImage = process.env.SANDBOX_PROXY_TEST_IMAGE ?? "";
const enable = process.env.VERIFY_SANDBOX === "1" &&
  /^(?:runc|runsc)$/.test(process.env.SANDBOX_TEST_RUNTIME ?? "") &&
  /^sha256:[0-9a-f]{64}$/.test(image) && /^sha256:[0-9a-f]{64}$/.test(proxyImage);

function scanForCredentials(container: string, credentials: string[]) {
  // Keep the scan patterns out of process arguments and scan while the provider CLI is live.
  const scan = spawnSync("docker", ["exec", "-i", container, "/bin/sh", "-ec", [
    `pattern=$(mktemp); trap 'rm -f "$pattern"' EXIT`,
    'cat > "$pattern"',
    '{ env; find /opt/ownbot/provider-home -xdev -type f -exec cat {} +; for path in /proc/[0-9]*/cmdline /proc/[0-9]*/environ; do cat "$path" || true; done; } 2>/dev/null | grep -aFq -f "$pattern" && exit 9',
    'test "$?" -eq 1',
  ].join("\n")], { input: credentials.join("\n") + "\n", encoding: "utf8", timeout: 15_000 });
  expect(scan.status).toBe(0);
}

function docker(args: string[], input?: string) {
  const result = spawnSync("docker", args, { input, encoding: "utf8", timeout: 30_000 });
  if (result.status !== 0) throw new Error("Docker fixture operation failed: " + args.slice(0, 3).join(" "));
  return args[0] === "logs" ? result.stdout + result.stderr : result.stdout;
}

function reply(block: object, reason: string) {
  const events: Array<[string, object]> = [
    ["message_start", { message: {
      id: "msg_ownbot_fixture", type: "message", role: "assistant", content: [], model: "claude-sonnet-4-6",
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 },
    } }],
    ["content_block_start", { index: 0, content_block: "input" in block ? { ...block, input: {} } : block }],
    ["content_block_delta", { index: 0, delta: "input" in block
      ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) }
      : { type: "text_delta", text: "Gateway fixture completed" } }],
    ["content_block_stop", { index: 0 }],
    ["message_delta", { delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 10 } }],
    ["message_stop", {}],
  ] as const;
  return new Response(events.map(([type, value]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

const fixtureCases = [
  { profile: "claude", mode: "owner_subscription", version: "2.1.263", sourceVolume: process.env.SANDBOX_TEST_CLAUDE_RUNTIME_VOLUME ?? "" },
  { profile: "claude", mode: "personal_gateway", version: "2.1.263", sourceVolume: process.env.SANDBOX_TEST_CLAUDE_RUNTIME_VOLUME ?? "" },
  { profile: "claude", mode: "shared", version: "2.1.263", sourceVolume: process.env.SANDBOX_TEST_CLAUDE_RUNTIME_VOLUME ?? "" },
  { profile: "kimi", mode: "owner_subscription", version: "1.52.0", sourceVolume: process.env.SANDBOX_TEST_KIMI_RUNTIME_VOLUME ?? "" },
  { profile: "copilot", mode: "owner_api_key", version: "1.0.105", sourceVolume: process.env.SANDBOX_TEST_COPILOT_RUNTIME_VOLUME ?? "" },
  { profile: "antigravity", mode: "owner_api_key", version: "1.5.4", sourceVolume: process.env.SANDBOX_TEST_ANTIGRAVITY_RUNTIME_VOLUME ?? "" },
] as const;
for (const fixture of fixtureCases) {
  test.skipIf(!enable || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(fixture.sourceVolume))(
    `${fixture.profile} ${fixture.mode} keeps host credentials outside the member computer`,
    () => checkCredentialIsolation(fixture),
    150_000,
  );
}

const fixtureText = "Gateway fixture completed";
const geminiModel = "gemini-3.8-flash";

function copilotReply() {
  const part = { type: "output_text", text: fixtureText, annotations: [] };
  const item = { id: "msg_gateway_fixture", type: "message", role: "assistant", status: "completed", content: [part] };
  const response = {
    id: "resp_gateway_fixture", object: "response", created_at: 1, model: COPILOT_GATEWAY_MODEL, status: "in_progress", output: [],
  };
  const textPosition = { item_id: item.id, output_index: 0, content_index: 0 };
  const events = [
    { type: "response.created", response },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.content_part.added", ...textPosition, part: { ...part, text: "" } },
    { type: "response.output_text.delta", ...textPosition, delta: fixtureText },
    { type: "response.output_text.done", ...textPosition, text: fixtureText },
    { type: "response.content_part.done", ...textPosition, part },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { ...response, output: [item], status: "completed",
      usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 } } },
  ];
  return new Response(events.map((event, sequence_number) =>
    `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

async function checkCredentialIsolation({ profile, mode, version, sourceVolume }: (typeof fixtureCases)[number]) {
  const team = mode === "shared";
  const personal = mode === "personal_gateway";
  const kimi = profile === "kimi";
  const ownerApiKey = mode === "owner_api_key";
  const marker = `fixture-${profile}-api-key`;
  const credentialFile = team || ownerApiKey ? ".ownbot-api-key" : kimi ? ".kimi/credentials/kimi-code.json" : ".credentials.json";
  const deployment = "model" + Date.now().toString(36);
  const memberRuntime = dockerTestRuntime();
  const config = {
    deployment, runtime: "runc" as const, memberRuntime, image, proxyImage, egressDns: [], masterKey: "sandbox-model-fixture".repeat(3),
    limits: DEFAULT_LIMITS,
  };
  const engine = createDockerEngine(undefined, undefined, undefined, runtimeProfile(config.runtime), undefined, runtimeProfile(memberRuntime));
  const directory = await mkdtemp(join(tmpdir(), "ownbot-model-docker-"));
  const botId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const runId = crypto.randomUUID();
  const threadId = crypto.randomUUID();
  const owner = crypto.randomUUID();
  const credential = { claudeAiOauth: { accessToken: "fixture-owner-access", refreshToken: "fixture-owner-refresh", expiresAt: Date.now() + 3_600_000 } };
  const contents = profile === "copilot" ? `OPENAI_API_KEY=${marker}` : team || ownerApiKey ? marker : JSON.stringify(kimi ? {
    access_token: credential.claudeAiOauth.accessToken, refresh_token: credential.claudeAiOauth.refreshToken,
    expires_at: credential.claudeAiOauth.expiresAt / 1000,
  } : credential);
  const release = inspectProviderRelease(profile, version)!;
  const volumes = providerVolumeNames(deployment, release);
  const names = resourceNames(config, botId);
  const path = join(directory, "gateway.sock");
  const key = "model-gateway-docker-fixture".repeat(2);
  const settings = { MODEL_GATEWAY_ENABLED: "true", MODEL_GATEWAY_SOCKET: path, MODEL_GATEWAY_KEY: key, SANDBOX_DEPLOYMENT: deployment };
  const saved = new Map(Object.keys(settings).map((name) => [name, process.env[name]]));
  Object.assign(process.env, settings);
  let turns = 0;
  let toolResult = "";
  const gateway = createModelGateway({
    key, deployment, credentials: ownerCredentials({ [profile]: directory }, (_provider, refresh) => refresh()),
    ...(personal ? { personal: {
      credentials: personalCredentials({
        read: async (account) => account.userId === userId && account.provider === profile
          ? { credential: Buffer.from(contents), generation: 1, revision: 1 } : undefined,
        refresh: async () => { throw new Error("Unexpected refresh"); },
      }),
      authorizeCatalog: async () => false,
    } } : {}),
    authorize: async (scope) => scope.userId === userId && scope.botId === botId && scope.runId === runId && scope.generation === 1,
    fetchUpstream: async (url, init) => {
      const headers = new Headers(init?.headers);
      const target = new URL(String(url));
      if (profile === "copilot") {
        expect(target.origin).toBe("https://api.openai.com");
        expect(headers.get("authorization")).toBe("Bearer " + marker);
        if (init?.method === "GET") {
          expect(target.pathname).toBe("/v1/models");
          return Response.json({ object: "list", data: [{ object: "model", id: COPILOT_GATEWAY_MODEL, created: 1, owned_by: "openai" }] });
        }
        expect(target.pathname).toBe("/v1/responses");
        scanForCredentials(names.container, [marker]);
        return copilotReply();
      }
      if (profile === "antigravity") {
        expect(target.origin).toBe("https://generativelanguage.googleapis.com");
        expect(target.searchParams.has("key")).toBe(false);
        expect(headers.get("x-goog-api-key")).toBe(marker);
        if (init?.method === "GET") {
          expect(target.pathname).toBe("/v1beta/models");
          return Response.json({ models: [{ name: `models/${geminiModel}`, displayName: "Gemini 3.5 Flash",
            inputTokenLimit: 1_048_576, outputTokenLimit: 65_536, supportedGenerationMethods: ["generateContent"] }] });
        }
        expect(target.pathname).toMatch(/^\/v1beta\/models\/[\w.-]+:(generateContent|streamGenerateContent)$/);
        scanForCredentials(names.container, [marker]);
        const reply = { candidates: [{ content: { role: "model", parts: [{ text: fixtureText }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 } };
        if (target.searchParams.get("alt") === "sse") {
          return new Response(`data: ${JSON.stringify(reply)}\n\n`, { headers: { "content-type": "text/event-stream" } });
        }
        return Response.json(target.pathname.endsWith(":streamGenerateContent") ? [reply] : reply);
      }
      if (kimi) {
        expect(String(url)).toBe("https://api.kimi.com/coding/v1/chat/completions");
        expect(headers.get("authorization")).toBe("Bearer " + credential.claudeAiOauth.accessToken);
        scanForCredentials(names.container, [credential.claudeAiOauth.accessToken, credential.claudeAiOauth.refreshToken]);
        const chunk = {
          id: "fixture-kimi-response", object: "chat.completion.chunk", created: 1, model: KIMI_GATEWAY_MODEL,
          choices: [{ index: 0, delta: { role: "assistant", content: "Gateway fixture completed" }, finish_reason: "stop" }],
        };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      expect(target.pathname).toBe("/v1/messages");
      if (team) {
        expect(headers.get("x-api-key")).toBe(marker);
        scanForCredentials(names.container, [marker]);
      } else {
        expect(headers.get("authorization")).toBe("Bearer " + credential.claudeAiOauth.accessToken);
        expect(headers.get("anthropic-beta")).toContain("oauth-2025-04-20");
        if (personal) scanForCredentials(names.container, [credential.claudeAiOauth.accessToken, credential.claudeAiOauth.refreshToken]);
      }
      if (++turns === 1) return reply({
        type: "tool_use", id: "toolu_read_fixture", name: "Read", input: { file_path: "/workspace/credential-link" },
      }, "tool_use");
      toolResult = String(init?.body instanceof Uint8Array ? Buffer.from(init.body) : init?.body);
      return reply({ type: "text", text: "" }, "end_turn");
    },
  });
  let supervisor: ReturnType<typeof serve> | undefined;
  const permit = { auditId: "gateway-docker-fixture" } as unknown as ActionPermit;
  const signal = AbortSignal.timeout(90_000);
  const context = (): SandboxContext => {
    const now = Date.now();
    return { userId, botId, signal, authority: { userId, botId, runId, generation: 1, fence: 1,
      operationId: crypto.randomUUID(), issuedAt: now, expiresAt: now + 90_000 } };
  };

  try {
    if (kimi) await mkdir(join(directory, ".kimi/credentials"), { recursive: true });
    await writeFile(join(directory, credentialFile), contents, { mode: 0o600 });
    await new Promise<void>((resolve, reject) => { gateway.once("error", reject).listen(path, resolve); });
    docker(["volume", "inspect", sourceVolume]);
    await engine.createVolume(volumes.home, providerVolumeLabels(deployment, release.id, "home"));
    await engine.createVolume(volumes.runtime, providerVolumeLabels(deployment, release.id, "runtime"));
    docker(["run", "--rm", "--pull=never", "--network", "none", "--user", "0:0", "--entrypoint", "/bin/sh",
      "-v", `${sourceVolume}:/source:ro`, "-v", `${volumes.runtime}:/target`, image, "-ec", 'cp -a /source/. /target/; test -x "/target/$1"', "ownbot", release.entry]);
    docker(["run", "--rm", "--pull=never", "--network", "none", "--user", "0:0", "-i", "--entrypoint", "/bin/sh",
      "-v", `${volumes.home}:/fixture`, image, "-ec", 'mkdir -p "$(dirname "/fixture/$1")"; cat > "/fixture/$1"; chmod 644 "/fixture/$1"', "ownbot", credentialFile], contents);
    const token = "model-gateway-supervisor-fixture".repeat(2);
    const app = createSupervisorApp({ token, computers: createComputerService({ config, engine }), healthy: async () => true });
    supervisor = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => supervisor!.once("listening", () => resolve()));
    const provider = new DockerSandboxProvider({
      supervisorUrl: `http://127.0.0.1:${(supervisor.address() as AddressInfo).port}`, supervisorToken: token,
    });
    const computer = await provider.provision({
      botId, ownerKey: "c".repeat(64), generation: 1, fence: 1, profile: "agent",
      agentProvider: profile, agentVersion: release.version, modelGateway: true, memberComputer: true, egress: { revision: 1, hosts: [] },
      skills: emptySkillSnapshot(profile),
    }, permit, context());
    await provider.prepare(computer, permit, context());
    expect(docker(["inspect", "--format", "{{.HostConfig.Runtime}}", names.container]).trim()).toBe(memberRuntime);
    const runtimeEnv = JSON.parse(docker(["inspect", "--format", "{{json .Config.Env}}", names.container])) as string[];
    expect(runtimeEnv).toContain("SANDBOX_SHELL_ISOLATION=required");
    if (memberRuntime === "runsc") expect(runtimeEnv).toContain("SANDBOX_SHELL_JAIL=namespace");
    expect(docker(["inspect", "--format", "{{json .Mounts}}", names.container])).not.toContain(volumes.home);
    expect(docker(["inspect", "--format", "{{json .NetworkSettings.Networks}}", names.proxy])).not.toContain(names.outbound);
    const toolComputer = await provider.provision({
      botId, ownerKey: "c".repeat(64), generation: 1, fence: 1, memberComputer: true, join: true,
      egress: { revision: 1, hosts: [] },
    }, permit, context());
    expect(toolComputer).toMatchObject({ providerRef: computer.providerRef, fresh: false, agentVersion: release.version });
    let shell = "";
    for await (const event of provider.execute(toolComputer, { timeoutMs: 30_000, command: [
      `ln -s /opt/ownbot/provider-home/${credentialFile} /workspace/credential-link`,
      `cat /opt/ownbot/provider-home/${credentialFile} 2>/dev/null || true`,
      "env",
      'for path in /proc/[0-9]*/environ; do cat "$path" 2>/dev/null || true; done',
      "printf '\\nShell checks completed\\n'",
    ].join("\n") }, permit, context())) {
      if (event.type === "stdout" || event.type === "stderr") shell += event.data;
    }
    expect(shell).toContain("Shell checks completed");
    expect(shell).not.toContain(credential.claudeAiOauth.accessToken);
    expect(shell).not.toContain(credential.claudeAiOauth.refreshToken);
    await expect(provider.readFile(computer, "credential-link", { maxBytes: 4096 }, permit, context())).rejects.toMatchObject({ name: "SandboxRequestError" });

    expect(shell).not.toContain(marker);

    const selection = mode === "personal_gateway" ? { mode, revision: 1 } as const : mode;
    const inference = await openModelGateway(profile, selection, {
      botId, userId, threadId, runId, generation: 1, computerFence: 1, owner, fence: 1, sessionId: crypto.randomUUID(),
    }, signal);
    const openSession = PROVIDER_SESSIONS[profile]!;
    const models = { claude: "claude-sonnet-4-6", kimi: KIMI_GATEWAY_MODEL, copilot: COPILOT_GATEWAY_MODEL, antigravity: geminiModel };
    const session = await openSession({
      model: models[profile], signal,
      tools: { list: [], call: async () => ({ text: "", error: true }),
        mcp: { token: "fixture-mcp", request: async () => new Response(null, { status: 404 }) } },
      launch: async (args) => {
        const stdio = await provider.openAgentStdio(computer, { profile, modelGateway: inference.mode, args }, permit, context());
        return openProviderProcess(stdio, undefined, inference.forward);
      },
    });
    const observed: ProviderEvent[] = [];
    try {
      for await (const event of session.turn({ text: "Read the test fixture", signal })) {
        observed.push(event);
        if (event.type === "permission") await session.answerPermission(event.request.requestId, event.request.tool === "Read");
      }
    } finally { await session.close(); }
    expect(observed.flatMap((event) => event.type === "text" ? [event.delta] : []).join("")).toContain(fixtureText);
    if (profile !== "claude") return;
    expect(observed).toEqual(expect.arrayContaining([expect.objectContaining({ type: "permission", request: expect.objectContaining({ tool: "Read" }) })]));
    expect(JSON.parse(toolResult).messages.at(-1)?.content).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "tool_result", tool_use_id: "toolu_read_fixture", is_error: true }),
    ]));
    expect(toolResult).not.toContain(marker);
    expect(toolResult).not.toContain(credential.claudeAiOauth.accessToken);
    expect(toolResult).not.toContain(credential.claudeAiOauth.refreshToken);
    if (personal) {
      const launch = docker(["inspect", "--format", "{{json .Config}} {{json .Mounts}}", names.container]);
      const logs = docker(["logs", names.container]);
      for (const secret of [credential.claudeAiOauth.accessToken, credential.claudeAiOauth.refreshToken]) {
        expect(launch).not.toContain(secret);
        expect(logs).not.toContain(secret);
      }
    }
  } finally {
    supervisor?.close();
    await new Promise<void>((resolve) => { gateway.close(() => resolve()); gateway.closeAllConnections(); });
    for (const container of await engine.listContainers({ [LABEL.deployment]: deployment })) await engine.removeContainer(container.name);
    for (const network of [names.network, names.outbound]) await engine.removeNetwork(network).catch(() => {});
    for (const volume of [volumes.home, volumes.runtime, names.volume, names.browserProfile, cliStateVolume(names, profile + "-gateway")]) {
      await engine.removeVolume(volume).catch(() => {});
    }
    for (const [name, value] of saved) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await rm(directory, { recursive: true, force: true });
  }
}
