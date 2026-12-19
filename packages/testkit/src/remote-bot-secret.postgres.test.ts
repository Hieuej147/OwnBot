import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createRunWorker } from "@ownbot/runner/services/run-worker.ts";
import { createSecretStore, SecretStoreError } from "@ownbot/adapters";
import { archiveThread, bots, createThread, deleteThread, deleteUsersByIds, getBotForUser, jobOutbox } from "@ownbot/db";
import { parseRemoteAgentSettings } from "@ownbot/runner/env.ts";
import { createDbSecretRecords } from "@ownbot/runner/services/secrets.ts";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { type AgentHarness, asUser, createAgentHarness, postRun, readSseEvents, runBody, seedActor } from "./harness.ts";
import { type AgUiEmulator, startAgUiEmulator } from "./agui-emulator.ts";

/**
 * A remote bot's own key (OpenBot-style connect form): stored as one of the owner's secrets, sent
 * only to the origin it was saved for, cleared with a runtime change, and the Test button.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
const KEY = "Bearer bot_key_value_0123456789";
const ENV_KEY = "Bearer env_key_value_0123456789";

describe.skipIf(!enabled)("remote bot secret (Postgres, emulator)", () => {
  let emulator: AgUiEmulator;
  let harness: AgentHarness;
  const actors: string[] = [];

  beforeAll(async () => {
    emulator = await startAgUiEmulator();
    harness = createAgentHarness({
      remoteAgents: parseRemoteAgentSettings({
        REMOTE_AGENT_PRIVATE_ORIGINS: emulator.origin,
        REMOTE_AGENT_CREDENTIALS: JSON.stringify({ [emulator.origin]: { header: "Authorization", value: ENV_KEY } }),
        REMOTE_AGENT_IDLE_TIMEOUT_MS: "2000",
      }),
      secrets: (db) => createSecretStore({ records: createDbSecretRecords(db), encryptionKey: randomBytes(32).toString("base64") }),
    });
  });

  afterAll(async () => {
    if (harness) await deleteUsersByIds(harness.db, actors);
    await harness?.close();
    await emulator?.stop();
  });

  async function actor(): Promise<string> {
    const id = await seedActor(harness.db);
    actors.push(id);
    return id;
  }

  const call = (userId: string, method: string, path: string, body?: unknown) => harness.app.request(path, {
    method, headers: { "content-type": "application/json", ...asUser(userId) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  async function secret(userId: string, value = KEY): Promise<string> {
    const response = await call(userId, "POST", "/api/secrets", { name: `Agent key ${crypto.randomUUID().slice(0, 8)}`, value });
    expect(response.status).toBe(201);
    return ((await response.json()) as { secret: { id: string } }).secret.id;
  }

  async function remoteBot(userId: string, runtime: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    const response = await call(userId, "POST", "/api/bots", { name: "Ledger", runtime: { kind: "agui_remote", ...runtime }, ...extra });
    return response;
  }

  const finished = () => emulator.respondWith({ kind: "replay", frames: [
    { type: "RUN_STARTED" },
    { type: "TEXT_MESSAGE_START", messageId: crypto.randomUUID(), role: "assistant" },
    { type: "RUN_FINISHED" },
  ] });

  test("the bot's key and display name reach its agent; the host credential is not sent with it", async () => {
    const userId = await actor();
    const secretId = await secret(userId);
    const created = await remoteBot(userId, { endpointUrl: emulator.url, secretId, secretHeader: "X-Api-Key" },
      { title: "Finance Operations", description: "Tracks team expenses.", instructions: "Private standing instructions." });
    expect(created.status).toBe(201);
    const { bot } = (await created.json()) as { bot: { id: string; runtime: Record<string, unknown> } };
    expect(bot.runtime).toEqual({ kind: "agui_remote", endpointUrl: emulator.url, secretId, secretHeader: "X-Api-Key" });
    expect(JSON.stringify(bot)).not.toContain("bot_key_value");

    finished();
    const before = emulator.requests.length;
    const response = await postRun(harness.app, { userId, botId: bot.id, body: runBody({
      threadId: crypto.randomUUID(), messages: [{ id: crypto.randomUUID(), role: "user", content: "Lunch 12 USD" }],
    }) });
    expect(response.status).toBe(200);
    await readSseEvents(response);
    const request = emulator.requests[before]!;
    expect(request.headers["x-api-key"]).toBe(KEY);
    expect(request.headers.authorization).toBeUndefined();
    expect(request.body?.context).toEqual(expect.arrayContaining([
      { description: "OwnBot bot name", value: "Ledger" },
      { description: "OwnBot host guidance", value: expect.any(String) },
    ]));
    expect(JSON.stringify(request.body?.context)).not.toMatch(/OwnBot bot role|OwnBot bot instructions|Finance Operations|Tracks team expenses|Private standing instructions/);
  });

  test("a bot cannot name another user's secret, nor a secret without its header", async () => {
    const owner = await actor();
    const other = await actor();
    const othersSecret = await secret(other);
    const refused = await remoteBot(owner, { endpointUrl: emulator.url, secretId: othersSecret, secretHeader: "Authorization" });
    expect(refused.status).toBe(400);
    const unpaired = await remoteBot(owner, { endpointUrl: emulator.url, secretId: await secret(owner) });
    expect(unpaired.status).toBe(400);
  });

  test("a runtime change that does not name the secret clears it, and the host credential applies again", async () => {
    const userId = await actor();
    const secretId = await secret(userId);
    const created = await remoteBot(userId, { endpointUrl: emulator.url, secretId, secretHeader: "X-Api-Key" });
    const botId = ((await created.json()) as { bot: { id: string } }).bot.id;
    const changed = await call(userId, "PATCH", `/api/bots/${botId}`, { runtime: { kind: "agui_remote", endpointUrl: `${emulator.url}v2` } });
    expect(changed.status).toBe(200);
    expect(await getBotForUser(harness.db, { userId, botId })).toMatchObject({ runtimeSecretId: null, runtimeSecretHeader: null });

    finished();
    const before = emulator.requests.length;
    const response = await postRun(harness.app, { userId, botId, body: runBody({
      threadId: crypto.randomUUID(), messages: [{ id: crypto.randomUUID(), role: "user", content: "hello" }],
    }) });
    await readSseEvents(response);
    expect(emulator.requests[before]!.headers["x-api-key"]).toBeUndefined();
    expect(emulator.requests[before]!.headers.authorization).toBe(ENV_KEY);
  });

  test("a secret a bot uses cannot be deleted until the bot lets it go", async () => {
    const userId = await actor();
    const secretId = await secret(userId);
    const created = await remoteBot(userId, { endpointUrl: emulator.url, secretId, secretHeader: "Authorization" });
    const botId = ((await created.json()) as { bot: { id: string } }).bot.id;
    expect((await call(userId, "DELETE", `/api/secrets/${secretId}`)).status).toBe(409);
    const released = await call(userId, "PATCH", `/api/bots/${botId}`, { runtime: { kind: "agui_remote", endpointUrl: emulator.url } });
    expect(released.status).toBe(200);
    expect((await call(userId, "DELETE", `/api/secrets/${secretId}`)).status).toBe(204);
  });

  test("a deleted bot's cleanup drops a missing saved credential without trying the host key", async () => {
    const userId = await actor();
    const secretId = await secret(userId);
    const created = await remoteBot(userId, { endpointUrl: emulator.url, secretId, secretHeader: "X-Api-Key" });
    const botId = ((await created.json()) as { bot: { id: string } }).bot.id;
    const { id: threadId } = await createThread(harness.db, { userId, botId });
    await archiveThread(harness.db, { userId, threadId });
    expect(await deleteThread(harness.db, { userId, threadId })).toBe(true);
    await harness.db.delete(bots).where(and(eq(bots.id, botId), eq(bots.userId, userId)));
    expect((await call(userId, "DELETE", `/api/secrets/${secretId}`)).status).toBe(204);
    const key = `${userId}:remote.delete:${threadId}`;
    const scope = and(eq(jobOutbox.userId, userId), eq(jobOutbox.key, key));
    const [row] = await harness.db.select().from(jobOutbox).where(scope);
    if (row?.job.name !== "remote.delete") throw new Error("Missing remote deletion job");
    expect(row.job.payload.credential).toEqual({ userId, secretId, header: "X-Api-Key" });
    expect(JSON.stringify(row.job)).not.toContain(KEY);
    const before = emulator.requests.length;
    const worker = createRunWorker({ db: harness.db, runs: harness.runs,
      remoteAgents: parseRemoteAgentSettings({
        REMOTE_AGENT_PRIVATE_ORIGINS: emulator.origin,
        REMOTE_AGENT_CREDENTIALS: JSON.stringify({ [emulator.origin]: { header: "Authorization", value: ENV_KEY } }),
      }),
      remoteSecrets: { load: async () => { throw new SecretStoreError("not_found"); } },
      host: { async start() {}, async stop() {}, completion: Promise.resolve() },
    });
    await worker.handlers["remote.delete"](row.job.payload, { userId, key, revision: row.revision });
    const [retired] = await harness.db.select().from(jobOutbox).where(scope);
    expect(retired?.operation).toBe("cancel");
    expect(emulator.requests).toHaveLength(before);
  });

  test("Test button: a typed key, the bot's saved key for its origin only, and failures", async () => {
    const userId = await actor();
    const secretId = await secret(userId);
    const created = await remoteBot(userId, { endpointUrl: emulator.url, secretId, secretHeader: "X-Api-Key" });
    const botId = ((await created.json()) as { bot: { id: string } }).bot.id;
    const test = (body: unknown) => call(userId, "POST", "/api/remote-agents/test", body);

    finished();
    let before = emulator.requests.length;
    const typed = await test({ endpointUrl: emulator.url, credential: { header: "X-Other", value: "typed_value_0123456789" } });
    expect(await typed.json()).toEqual({ ok: true, events: ["RUN_STARTED", "TEXT_MESSAGE_START", "RUN_FINISHED"] });
    expect(emulator.requests[before]!.headers["x-other"]).toBe("typed_value_0123456789");

    before = emulator.requests.length;
    expect((await (await test({ endpointUrl: emulator.url, botId })).json())).toMatchObject({ ok: true });
    expect(emulator.requests[before]!.headers["x-api-key"]).toBe(KEY);

    // Another origin never gets the saved key (localhost names the same emulator on another origin).
    const elsewhere = emulator.url.replace("127.0.0.1", "localhost");
    expect(await (await test({ endpointUrl: elsewhere, botId })).json()).toEqual({ ok: false, reason: "address_not_allowed" });

    emulator.respondWith({ kind: "status", status: 401, contentType: "application/json", body: "{}" });
    expect(await (await test({ endpointUrl: emulator.url })).json()).toEqual({ ok: false, reason: "unauthorized", status: 401 });
    emulator.respondWith({ kind: "status", status: 200, contentType: "text/html", body: "<html></html>" });
    expect(await (await test({ endpointUrl: emulator.url })).json()).toEqual({ ok: false, reason: "not_agui" });

    const stranger = await actor();
    expect((await call(stranger, "POST", "/api/remote-agents/test", { endpointUrl: emulator.url, botId })).status).toBe(404);
    finished();
  });
});
