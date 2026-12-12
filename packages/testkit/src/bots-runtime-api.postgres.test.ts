import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { type DatabaseHandle, createDb, deleteUsersByIds, getBotForUser } from "@ownbot/db";
import { createApp } from "@ownbot/server";
import { ProvidersResponseSchema } from "@ownbot/contracts";
import { parseRemoteAgentSettings } from "@ownbot/runner/env.ts";
import type { Hono } from "hono";
import { seedActor, asUser } from "./harness.ts";

/** A bot's runtime through the bots API: strict body, static URL rules, owner only. */

const enabled = process.env.VERIFY_DATABASE === "1";

type Runtime = { kind: "agui_remote"; endpointUrl: string } | { kind: "cli"; provider: string | null };
interface BotJson {
  id: string;
  modelId: string | null;
  runtime: Runtime;
}

describe.skipIf(!enabled)("bots API: runtime", () => {
  let handle: DatabaseHandle;
  let app: Hono;
  const actors: string[] = [];

  beforeAll(() => {
    handle = createDb();
    app = createApp({ durable: false,
      db: handle.db,
      remoteAgents: parseRemoteAgentSettings({ REMOTE_AGENT_PRIVATE_ORIGINS: "http://localhost:8123" }),
    });
  });

  afterAll(async () => {
    await deleteUsersByIds(handle.db, actors);
    await handle?.close();
  });

  async function makeActor(): Promise<string> {
    const id = await seedActor(handle.db);
    actors.push(id);
    return id;
  }

  const api = (userId: string, method: string, path: string, body?: unknown) =>
    Promise.resolve(
      app.request(`/api/bots${path}`, {
        method,
        headers: { "content-type": "application/json", ...asUser(userId) },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );

  async function created(userId: string, body: Record<string, unknown>): Promise<BotJson> {
    const response = await api(userId, "POST", "", body);
    expect(response.status).toBe(201);
    return ((await response.json()) as { bot: BotJson }).bot;
  }

  test("lists providers, stores CLI configuration and clears it when changing runtime", async () => {
    const userId = await makeActor();
    const catalog = await app.request("/api/providers", { headers: asUser(userId) });
    expect(catalog.status).toBe(200);
    const { providers } = ProvidersResponseSchema.parse(await catalog.json());
    expect(new Set(providers.map(({ id }) => id)).size).toBe(18);
    for (const provider of [undefined, "unknown"]) {
      const refused = await api(userId, "POST", "", { name: "Invalid", runtime: { kind: "cli", provider } });
      expect(refused.status).toBe(400);
    }
    const runtime = { kind: "cli", provider: "codex" };
    const bot = await created(userId, { name: "CLI", runtime, modelId: "example-model" });
    expect(bot).toMatchObject({ runtime, modelId: "example-model" });
    expect(await getBotForUser(handle.db, { userId, botId: bot.id })).toMatchObject({
      runtimeKind: "cli", provider: "codex", runtimeEndpointUrl: null,
    });
    const changed = await api(userId, "PATCH", `/${bot.id}`, { runtime: { kind: "agui_remote", endpointUrl: "https://agent.example.com/" } });
    expect(changed.status).toBe(200);
    expect(await getBotForUser(handle.db, { userId, botId: bot.id })).toMatchObject({
      runtimeKind: "agui_remote", provider: null,
    });
  });

  test("an unconfigured bot can choose a provider and model and switch runtimes", async () => {
    const userId = await makeActor();
    const bot = await created(userId, { name: "Unconfigured" });
    expect(bot.runtime).toEqual({ kind: "cli", provider: null });
    const configured = await api(userId, "PATCH", `/${bot.id}`, { runtime: { kind: "cli", provider: "openrouter" }, modelId: "provider-model" });
    expect(await configured.json()).toMatchObject({ bot: { runtime: { kind: "cli", provider: "openrouter" }, modelId: "provider-model" } });

    const remote = await api(userId, "PATCH", `/${bot.id}`, { runtime: { kind: "agui_remote", endpointUrl: "https://Agent.Example.com:443/ag-ui" } });
    expect(remote.status).toBe(200);
    expect(((await remote.json()) as { bot: BotJson }).bot.runtime).toEqual({ kind: "agui_remote", endpointUrl: "https://agent.example.com/ag-ui" });

    const got = (await (await api(userId, "GET", `/${bot.id}`)).json()) as { bot: BotJson };
    expect(got.bot.runtime).toEqual({ kind: "agui_remote", endpointUrl: "https://agent.example.com/ag-ui" });
    const listed = (await (await api(userId, "GET", "")).json()) as { bots: BotJson[] };
    expect(listed.bots.find((entry) => entry.id === bot.id)?.runtime).toEqual(got.bot.runtime);

    const cli = await api(userId, "PATCH", `/${bot.id}`, { runtime: { kind: "cli", provider: "codex" } });
    expect(((await cli.json()) as { bot: BotJson }).bot.runtime).toEqual({ kind: "cli", provider: "codex" });
    expect(await getBotForUser(handle.db, { botId: bot.id, userId })).toMatchObject({ runtimeKind: "cli", runtimeEndpointUrl: null });
  });

  test("any public https endpoint entered in the app is accepted without an operator list", async () => {
    const userId = await makeActor();
    const bot = await created(userId, { name: "Hosted", runtime: { kind: "agui_remote", endpointUrl: "https://my-agent.example.net/ag-ui" } });
    expect(bot.runtime).toEqual({ kind: "agui_remote", endpointUrl: "https://my-agent.example.net/ag-ui" });
  });

  test("a remote bot can be created at once; other fields of the PATCH are kept", async () => {
    const userId = await makeActor();
    const bot = await created(userId, { name: "Remote", runtime: { kind: "agui_remote", endpointUrl: "http://localhost:8123" } });
    expect(bot.runtime).toEqual({ kind: "agui_remote", endpointUrl: "http://localhost:8123/" });

    const renamed = await api(userId, "PATCH", `/${bot.id}`, { name: "Renamed" });
    expect(((await renamed.json()) as { bot: BotJson }).bot.runtime).toEqual(bot.runtime);
  });

  test.each([
    ["plain http to a public host", { kind: "agui_remote", endpointUrl: "http://agent.example.com/" }, "scheme_not_allowed"],
    ["another port of a listed local host", { kind: "agui_remote", endpointUrl: "http://localhost:8124/" }, "address_not_allowed"],
    ["a private address not listed", { kind: "agui_remote", endpointUrl: "https://10.0.0.5/" }, "address_not_allowed"],
    ["the metadata address", { kind: "agui_remote", endpointUrl: "http://169.254.169.254/" }, "address_not_allowed"],
    ["credentials in the URL", { kind: "agui_remote", endpointUrl: "https://u:p@agent.example.com/" }, "credentials_not_allowed"],
    ["a fragment", { kind: "agui_remote", endpointUrl: "https://agent.example.com/#x" }, "fragment_not_allowed"],
    ["a file URL", { kind: "agui_remote", endpointUrl: "file:///etc/passwd" }, "scheme_not_allowed"],
  ])("400 for %s, nothing stored", async (_name, runtime, reason) => {
    const userId = await makeActor();
    const bot = await created(userId, { name: "Target" });
    for (const response of [
      await api(userId, "POST", "", { name: "New", runtime }),
      await api(userId, "PATCH", `/${bot.id}`, { runtime }),
    ]) {
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_endpoint_url", reason });
    }
    expect(await getBotForUser(handle.db, { botId: bot.id, userId })).toMatchObject({ runtimeKind: "cli", runtimeEndpointUrl: null });
  });

  test.each([
    ["an unknown kind", { kind: "cloud" }],
    ["a remote runtime without an endpoint", { kind: "agui_remote" }],
    ["the retired local runtime", { kind: "local" }],
    ["a CLI runtime without a provider", { kind: "cli", provider: null }],
    ["an extra field", { kind: "agui_remote", endpointUrl: "https://agent.example.com/", headers: { authorization: "x" } }],
    ["a non-string endpoint", { kind: "agui_remote", endpointUrl: 42 }],
  ])("400 invalid_body for %s (strict)", async (_name, runtime) => {
    const userId = await makeActor();
    const response = await api(userId, "POST", "", { name: "Strict", runtime });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_body" });
  });

  test("the server-side columns cannot be written directly", async () => {
    const userId = await makeActor();
    const response = await api(userId, "POST", "", { name: "Sneaky", runtimeKind: "agui_remote", runtimeEndpointUrl: "http://10.0.0.1/" });
    expect(response.status).toBe(400);
  });

  test("another user's bot: 404, and its runtime is unchanged", async () => {
    const owner = await makeActor();
    const other = await makeActor();
    const bot = await created(owner, { name: "Owned" });
    const response = await api(other, "PATCH", `/${bot.id}`, { runtime: { kind: "agui_remote", endpointUrl: "https://agent.example.com/" } });
    expect(response.status).toBe(404);
    expect(await getBotForUser(handle.db, { botId: bot.id, userId: owner })).toMatchObject({ runtimeKind: "cli", runtimeEndpointUrl: null });
  });
});
