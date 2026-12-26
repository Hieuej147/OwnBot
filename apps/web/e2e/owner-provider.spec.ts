import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type BrowserContext } from "@playwright/test";
import { FakeSandboxProvider } from "../../../packages/adapters/src/index.ts";
import { authorizeOwnerProviderRun, createBot, setProviderNativeToolMode, ensureSingleUser, DEV_USER_ID, users } from "../../../packages/db/src/index.ts";
import { createScratchDatabase, migrateScratchDatabase } from "../../../packages/db/src/migration-test-db.ts";
import { createSandboxLifecycle } from "../../../packages/runner/src/sandbox/lifecycle.ts";
import { createRunWorker } from "../../../packages/runner/src/services/run-worker.ts";
import { RunRegistry } from "../../../packages/runner/src/executor/run-registry.ts";
import { createCliRuntime } from "../../../packages/runner/src/executor/cli-runtime.ts";
import { createScheduleService } from "../../../packages/runner/src/services/schedules.ts";
import { createToolRegistry } from "../../../packages/runner/src/tools/governed.ts";
import { createDesktopTools } from "../../../packages/runner/src/tools/builtin/desktop.ts";
import { asUser, runBody, signInAs } from "../../../packages/testkit/src/harness.ts";
import { TEST_AUTH_SECRET } from "../../../packages/testkit/src/test-auth-env.ts";
import { createModelGateway } from "../../model-gateway/src/gateway.ts";
import { ownerCredentials } from "../../model-gateway/src/credentials.ts";
import { createApp, createAppAuth } from "../../server/src/index.ts";
import { assertE2eDatabaseUrl } from "./environment.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });

test("a granted member lists private computer tools and loses gateway access after revocation", async ({ browser, baseURL }) => {
  const databaseUrl = process.env.DATABASE_URL;
  assertE2eDatabaseUrl(databaseUrl);
  if (!baseURL) throw new Error("E2E browser origin required");
  const scratch = await createScratchDatabase(databaseUrl);
  const { handle } = scratch;
  const { db } = handle;
  const actor = crypto.randomUUID();
  const email = `gateway-${actor}@example.test`;
  const directory = await mkdtemp(join(tmpdir(), "ownbot-model-e2e-"));
  const socket = join(directory, "gateway.sock");
  const key = "e2e-model-gateway-fixture".repeat(2);
  const settings = { MODEL_GATEWAY_ENABLED: "true", MODEL_GATEWAY_SOCKET: socket, MODEL_GATEWAY_KEY: key, SANDBOX_DEPLOYMENT: "dev" };
  const saved = new Map(Object.keys(settings).map((name) => [name, process.env[name]]));
  Object.assign(process.env, settings);
  const marker = "fixture-owner-api-key";
  await writeFile(join(directory, ".ownbot-api-key"), marker);
  let upstreamCalls = 0;
  const endpoint = createModelGateway({
    key, deployment: "dev", credentials: ownerCredentials({ claude: directory, codex: directory }, (_provider, refresh) => refresh()),
    authorize: (scope, admit) => authorizeOwnerProviderRun(db, scope, admit),
    fetchUpstream: async (url, init) => {
      expect(String(url)).toBe("https://api.anthropic.com/v1/messages");
      expect(new Headers(init?.headers).get("x-api-key")).toBe(marker);
      upstreamCalls++;
      return new Response('data: {"text":"Hello through the gateway"}\n\n', { headers: { "content-type": "text/event-stream" } });
    },
  });
  await new Promise<void>((resolve, reject) => { endpoint.once("error", reject).listen(socket, resolve); });
  const fake = new FakeSandboxProvider();
  fake.agentStdio = async (request) => {
    expect(request.modelGateway).toBe("owner_api_key");
    let receive!: (value: string) => void;
    let fail!: (error: Error) => void;
    let finish!: () => void;
    const data = new Promise<string>((resolve, reject) => { receive = resolve; fail = reject; });
    const end = new Promise<void>((resolve) => { finish = resolve; });
    let body = "";
    return {
      events: (async function* (): AsyncGenerator<import("../../../packages/contracts/src/sandbox.ts").AgentStdioOutput> {
        yield { type: "model_request", id: 1, method: "POST", path: "/v1/messages",
          headers: { "content-type": "application/json" }, body: Buffer.from("{}").toString("base64") };
        const payload = await data;
        yield { type: "model_ack", id: 1 };
        yield { type: "stdout", data: Buffer.from(payload).toString("base64") };
        await end;
        yield { type: "exit", code: 0, clean: true };
      })(),
      answerModel: async (frame) => {
        if (frame.type === "model_data") { body += Buffer.from(frame.data, "base64").toString(); receive(body); }
        if (frame.type === "model_end") {
          if (frame.failed) fail(new Error("Model gateway failed"));
          finish();
        }
      },
      writeStdin: async () => {}, closeStdin: async () => {}, answerRelay: async () => {},
      stop() { receive(""); finish(); },
    };
  };
  const sandbox = createSandboxLifecycle({ db, provider: fake, deployment: "dev", egressCeiling: new Set() });
  const registry = new RunRegistry({ db });
  const worker = createRunWorker({
    db, runs: registry, cliSandbox: sandbox, cliOwner: async (userId) => userId === DEV_USER_ID,
    host: { async start() {}, async stop() {}, completion: Promise.resolve() },
    toolRegistry: [...createToolRegistry({ sandbox, schedules: createScheduleService(db) }), ...createDesktopTools(sandbox)],
    cliRuntime: () => createCliRuntime({
      provider: "claude",
      async start({ launch, tools, signal, hostShared }) {
        expect(hostShared).toBeUndefined();
        return {
          async *turn() {
            const child = await launch([], signal);
            let rendered = "";
            for await (const chunk of child.stdout) rendered += Buffer.from(chunk).toString();
            expect(await child.exited).toBe(0);
            const text = JSON.parse(rendered.trim().slice("data: ".length)).text;
            const directNames = tools.list.map(({ name }) => name);
            const deferredNames = [];
            for (const name of ["task_create", "schedule_list"]) {
              const result = await tools.call("tool_describe", { id: `ownbot.${name}` });
              expect(result.error).toBeFalsy();
              expect(result.text).toContain(name);
              deferredNames.push(name);
            }
            yield { type: "text", delta: [text, ...directNames, ...deferredNames].join(" ") };
            yield { type: "done" };
          },
          async answerPermission() {},
          async close() {},
        };
      },
    }),
  });
  const auth = createAppAuth(db, {
    mode: "providers", baseUrl: baseURL, trustedOrigins: [baseURL], secret: TEST_AUTH_SECRET,
    initialAdminEmails: ["dev@ownbot.local"], allowedEmailDomains: [],
    google: { clientId: "e2e-google-client", clientSecret: "e2e-google-secret" },
  });
  const app = createApp({ db, auth, listen: handle.listen });
  const contexts: BrowserContext[] = [];
  let botId: string | undefined;

  async function browserAs(id: string) {
    const context = await browser.newContext({ baseURL });
    contexts.push(context);
    await context.addCookies([{
      name: "ownbot.session_token", value: asUser(id).cookie!.slice("ownbot.session_token=".length), url: baseURL, httpOnly: true,
    }]);
    await context.route(/^https?:\/\/[^/]+\/api\//, async (route) => {
      const request = route.request();
      const response = await app.request(new Request(request.url(), {
        method: request.method(), headers: await request.allHeaders(), body: request.postData(),
      }));
      if (response.ok && request.method() === "POST" && new URL(request.url()).pathname === `/api/agents/${botId}/runs`) {
        const { threadId, runId } = request.postDataJSON();
        await worker.wakeRun({ userId: id, threadId, runId });
      }
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
    });
    return context.newPage();
  }

  try {
    await migrateScratchDatabase(scratch);
    // OwnBot-only mode for members, so the CLI catalog lists the governed file and command tools.
    await setProviderNativeToolMode(db, "claude", "ownbot_only");
    await ensureSingleUser(db);
    await db.insert(users).values({ id: actor, email, emailVerified: true });
    await signInAs(db, DEV_USER_ID, "owner");
    await signInAs(db, actor, "member");
    const bot = await createBot(db, { userId: actor, name: "Gateway fixture", provider: "claude", memberPrivate: true });
    botId = bot.id;
    const owner = await browserAs(DEV_USER_ID);
    const member = await browserAs(actor);
    await owner.goto("/admin/people");
    const row = owner.getByRole("list", { name: "People", exact: true }).getByRole("listitem").filter({ hasText: email });
    await row.getByRole("button", { name: "Access and sessions" }).click();
    const claude = row.locator("form").filter({ hasText: "Use my Claude Code account" });
    await claude.getByLabel("Credential").selectOption("owner_api_key");
    await claude.getByRole("switch", { name: "Accept the Claude Code terms" }).check();
    await claude.getByRole("button", { name: "Grant access" }).click();
    await expect(claude.getByRole("button", { name: "Revoke access" })).toBeVisible();
    await member.goto("/settings/workspace-providers");
    await expect(member.getByText("Owner-shared API key")).toBeVisible();

    const prompt = () => member.evaluate(async ({ bot, body }) => {
      const response = await fetch(`/api/agents/${bot}/runs`, { method: "POST", headers: { "content-type": "application/json" }, body });
      return { status: response.status, data: await response.text() };
    }, { bot: bot.id, body: runBody({ threadId: crypto.randomUUID(), messages: [{ id: crypto.randomUUID(), role: "user", content: "Hello" }] }) });
    const first = await prompt();
    expect(first.status).toBe(200);
    for (const name of ["Hello through the gateway", "run_command", "list_files", "read_file", "write_file",
      "browser_navigate", "computer_observe", "request_takeover", "task_create", "schedule_list"]) {
      expect(first.data).toContain(name);
    }
    expect(upstreamCalls).toBe(1);
    await member.reload();
    await expect(member.getByText(/1 runs today/)).toBeVisible();

    await claude.getByRole("button", { name: "Revoke access" }).click();
    await expect(claude.getByRole("button", { name: "Grant access" })).toBeVisible();
    await member.reload();
    await expect(member.getByText("Owner-shared API key")).toHaveCount(0);
    expect(await prompt()).toMatchObject({ status: 409, data: expect.stringContaining("provider_unavailable") });
    expect(upstreamCalls).toBe(1);
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
    await worker.stop();
    await new Promise<void>((resolve) => { endpoint.close(() => resolve()); endpoint.closeAllConnections(); });
    await scratch.drop();
    await rm(directory, { recursive: true, force: true });
    for (const [name, value] of saved) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});
