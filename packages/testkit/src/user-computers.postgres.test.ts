import { createHash } from "node:crypto";
import { FakeArtifactStore } from "@ownbot/adapters";
import { once } from "node:events";
import { defaultPolicy, ExecutionIntentSchema, HostDeviceCreatedSchema, USER_COMPUTER_MAX_MESSAGE_BYTES, UserComputerFromServerSchema, UserComputerListSchema, type UserComputerFrame, type UserComputerSystemInfo } from "@ownbot/contracts";
import {
  artifacts, auditEvents, claimRunLease, clearUserComputerPresence, eligibleUserComputerRun, listUserComputers, createBot, createThread, hostBotGrants, runs, userComputerGrants, userComputers, users, type Db,
} from "@ownbot/db";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "@ownbot/db/migration-test-db";
import { createApp, createAppAuth } from "@ownbot/server";
import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createComputerSockets } from "../../../apps/server/src/http/user-computer-socket.ts";
import { computerSocketFixture } from "../../../apps/server/src/http/user-computer.test-helper.ts";
import { createHttpUserComputerGateway } from "../../../apps/worker/src/user-computer-gateway.ts";
import { asUser, askBeforeChanges, signInAs } from "./harness.ts";
import { createActionGateway, createDbAuditStore, createDbPolicySource } from "@ownbot/runner/gateway/gateway.ts";
import { createToolRegistry, governedTools, isApprovalPending, runTools } from "@ownbot/runner/tools/governed.ts";
import { userComputerForRun } from "@ownbot/runner/services/user-computer-gateway.ts";
import { TEST_AUTH_SECRET } from "./test-auth-env.ts";

const origin = "https://ownbot.example.test";
const key = "test-secrets-key-for-computer-gateway";
const path = "/api/me/computers";
const bearer = (value: string) => ({ authorization: `Bearer ${value}` });

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("user computers", () => {
  let scratch: ScratchDatabase;
  let db: Db;
  let app: ReturnType<typeof createApp>;
  let fixture: Awaited<ReturnType<typeof computerSocketFixture>>;
  let socketAppAuth: ReturnType<typeof createAppAuth>;
  let owner: string;
  let member: string;

  const headers = (id: string) => ({ cookie: `__Secure-${asUser(id).cookie}`, origin, "content-type": "application/json" });

  async function device(userId: string) {
    const response = await app.request("/api/me/devices", {
      method: "POST", headers: headers(userId), body: JSON.stringify({ name: "Test desktop" }),
    });
    expect(response.status).toBe(201);
    return HostDeviceCreatedSchema.parse(await response.json());
  }

  async function list(userId: string) {
    const response = await app.request(path, { headers: headers(userId) });
    return UserComputerListSchema.parse(await response.json()).computers;
  }

  async function hidden(response: Response) {
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    db = scratch.handle.db;
    await migrate(db, { migrationsFolder });
    const identities = await db.insert(users).values([
      { email: "computer-owner@example.test", emailVerified: true },
      { email: "computer-member@example.test", emailVerified: true },
    ]).returning({ id: users.id });
    owner = identities[0]!.id;
    member = identities[1]!.id;
    await signInAs(db, owner, "owner");
    await signInAs(db, member, "member");
    const auth = createAppAuth(db, {
      mode: "providers", baseUrl: origin, trustedOrigins: [origin], secret: TEST_AUTH_SECRET,
      initialAdminEmails: [], allowedEmailDomains: [], google: { clientId: "test", clientSecret: "test" },
    });
    const computerSockets = createComputerSockets(db);
    socketAppAuth = auth;
    app = createApp({ db, auth, computerSockets, secretsKey: key, computerForwarding: { key } });
    fixture = await computerSocketFixture(db, app, computerSockets, auth, origin);
  });

  afterAll(async () => {
    try {
      await fixture?.close();
    } finally {
      await scratch?.drop();
    }
  });

  test("registrations are scoped to their device; revocation removes the computer and closes the socket", async () => {
    const desktop = await device(owner);
    const otherDevice = await device(member);
    const live = await fixture.hello(desktop.key);
    if (!("type" in live.result) || live.result.type !== "hello-ack") throw new Error("Expected hello acknowledgement");
    const id = live.result.computerId;

    expect(await list(owner)).toContainEqual(expect.objectContaining({ id, connected: true }));
    expect(await list(member)).toEqual([]);
    for (const [who, resourceId] of [[owner, "wrong"], [owner, crypto.randomUUID()], [member, id]] as const) {
      await hidden(await app.request(`${path}/${resourceId}`, { method: "DELETE", headers: headers(who) }));
    }
    const refused = await fixture.hello(otherDevice.key, { computerId: id });
    expect(await refused.closed).toEqual({ closed: 4404 });

    await clearUserComputerPresence(db);
    expect(await list(owner)).toContainEqual(expect.objectContaining({ id, connected: false }));
    const revoked = once(live.ws, "message");
    expect((await app.request("/api/me/devices/current", { method: "DELETE", headers: bearer(desktop.key) })).status).toBe(204);
    expect(JSON.parse(String((await revoked)[0]))).toEqual({ type: "revoked", reason: "device_revoked" });
    expect(await live.closed).toEqual({ closed: 4401 });
    expect(await list(owner)).toEqual([]);

    const rejectedUpgrade = fixture.dial(bearer(desktop.key));
    const [, response] = await once(rejectedUpgrade, "unexpected-response");
    expect(response.statusCode).toBe(401);
    response.resume();
    rejectedUpgrade.terminate();
  });

  test("members can grant accessible bots only for themselves", async () => {
    const bot = await createBot(db, { userId: owner, name: "Shared bot" });
    const grantPath = `/api/bots/${bot.id}/user-computer-grant`;
    const grant = (userId: string, data?: unknown) => app.request(grantPath, {
      headers: headers(userId), ...(data ? { method: "PUT", body: JSON.stringify(data) } : {}),
    });
    await hidden(await grant(member, { enabled: true }));
    await db.insert(hostBotGrants).values({ userId: member, botId: bot.id });
    expect(await (await grant(member)).json()).toEqual({ enabled: false });
    expect((await grant(member, { enabled: true, userId: owner })).status).toBe(400);
    expect(await (await grant(member, { enabled: true })).json()).toEqual({ enabled: true });
    expect(await (await grant(owner)).json()).toEqual({ enabled: false });
  });

  test("hello updates system facts only for the authenticated device", async () => {
    const desktop = await device(owner);
    const secondDesktop = await device(owner);
    const otherDevice = await device(member);
    const systemInfo: UserComputerSystemInfo = {
      platform: "linux", os: "Sample Linux", desktop: "Sample Desktop", session: "x11",
      user: "sample", home: "/var/home/sample", shell: "fish", folders: { downloads: "~/Descargas" },
    };
    const otherInfo = { ...systemInfo, folders: { downloads: "~/Other files" } };
    async function register(key: string, info?: UserComputerSystemInfo) {
      const live = await fixture.hello(key, info ? { systemInfo: info } : {});
      if (!("type" in live.result) || live.result.type !== "hello-ack") throw new Error("Expected hello acknowledgement");
      return live.result.computerId;
    }
    try {
      const id = await register(desktop.key, systemInfo);
      const secondId = await register(secondDesktop.key);
      const otherId = await register(otherDevice.key, otherInfo);
      const updated = { ...systemInfo, folders: { downloads: "~/Transferts" } };
      for (const key of [secondDesktop.key, otherDevice.key]) {
        const refused = await fixture.hello(key, { computerId: id, systemInfo: updated });
        expect(await refused.closed).toEqual({ closed: 4404 });
      }
      const live = await fixture.hello(desktop.key, { computerId: id, systemInfo: updated });
      expect(live.result).toEqual({ type: "hello-ack", computerId: id });
      expect(await register(desktop.key)).toBe(id);
      expect(await listUserComputers(db, owner)).toEqual(expect.arrayContaining([
        expect.objectContaining({ id, systemInfo: updated }),
        expect.objectContaining({ id: secondId, systemInfo: null }),
      ]));
      expect(await listUserComputers(db, member)).toContainEqual(expect.objectContaining({ id: otherId, systemInfo: otherInfo }));
      expect((await listUserComputers(db, member)).map((row) => row.id)).not.toContain(id);
    } finally {
      for (const { key } of [desktop, secondDesktop, otherDevice]) {
        await app.request("/api/me/devices/current", { method: "DELETE", headers: bearer(key) });
      }
    }
  });

  test("the worker pings a connected computer and audit stores only request scope", async () => {
    const desktop = await device(owner);
    const live = await fixture.hello(desktop.key);
    if (!("type" in live.result) || live.result.type !== "hello-ack") throw new Error("Expected hello acknowledgement");
    const id = live.result.computerId;
    const bot = await createBot(db, { userId: owner, name: "Ping bot" });
    const thread = await createThread(db, { userId: owner, botId: bot.id });
    const scope = { userId: owner, botId: bot.id, threadId: thread.id, runId: crypto.randomUUID() };
    await db.insert(runs).values({
      id: scope.runId, threadId: thread.id, status: "running", initiator: "person",
      executionIntent: {
        version: 1, initiator: "person", continuesRoutine: false, admitted: true, userMessages: [],
        resume: null, resumed: [], remote: [],
        bot: { id: bot.id, runtimeKind: "cli", runtimeEndpointUrl: null, instructions: "", modelId: null,
          thinkingLevel: null, reasoningDisplay: "off" },
      },
    });
    const path = `/api/bots/${bot.id}/user-computer-grant`;
    expect((await app.request(path, { method: "PUT", headers: headers(owner), body: '{"enabled":true}' })).status).toBe(200);
    const gateway = createHttpUserComputerGateway(fixture.url, key);
    const signal = new AbortController().signal;
    expect(await gateway.connected(scope, id, signal)).toBe(true);
    const ping = once(live.ws, "message");
    const response = gateway.request(scope, id, { type: "ping" }, signal)[Symbol.asyncIterator]();
    const reply = response.next();
    const message = JSON.parse(String((await ping)[0]));
    expect(message).toMatchObject({ type: "request", request: { type: "ping" } });
    const frame = { type: "ping", ok: true, at: 1797940800000 };
    live.ws.send(JSON.stringify({ type: "frame", id: message.id, frame }));
    expect(await reply).toEqual({ done: false, value: frame });
    expect((await response.next()).done).toBe(true);
    const rows = await db.select().from(auditEvents).where(eq(auditEvents.runId, scope.runId));
    expect(rows).toEqual([expect.objectContaining({ userId: owner, botId: bot.id, eventType: "user_computer.requested", target: { computerId: id } })]);
    const aborted = new AbortController();
    const nextPing = once(live.ws, "message");
    const stopped = gateway.request(scope, id, { type: "ping" }, aborted.signal)[Symbol.asyncIterator]().next();
    const stoppedResult = stopped.catch((error: unknown) => error);
    const inFlight = JSON.parse(String((await nextPing)[0]));
    expect(inFlight.type).toBe("request");
    const cancel = once(live.ws, "message");
    aborted.abort();
    expect(JSON.parse(String((await cancel)[0]))).toEqual({ type: "cancel", id: inFlight.id });
    expect(await stoppedResult).toMatchObject({ name: "AbortError" });

    live.ws.send("x".repeat(USER_COMPUTER_MAX_MESSAGE_BYTES + 1));
    expect(await live.closed).toEqual({ closed: 1009 });
  });
  test("governs desktop effects and stores an uploaded file for the run owner and thread", async () => {
    const desktop = await device(member);
    const bot = await createBot(db, { userId: member, name: "File bot", memberPrivate: true });
    const thread = await createThread(db, { userId: member, botId: bot.id });
    const scope = { userId: member, botId: bot.id, threadId: thread.id, runId: crypto.randomUUID(), initiator: "person" as const };
    const intent = ExecutionIntentSchema.parse({
      version: 1, initiator: "person", continuesRoutine: false, admitted: true, userMessages: [],
      resume: null, resumed: [], remote: [],
      bot: { id: bot.id, runtimeKind: "cli", runtimeEndpointUrl: null, instructions: "", modelId: null,
        thinkingLevel: null, reasoningDisplay: "off" },
    });
    await db.insert(runs).values({ id: scope.runId, threadId: thread.id, status: "queued", initiator: "person", executionIntent: intent });
    const lease = await claimRunLease(db, { ...scope, owner: crypto.randomUUID(), durationMs: 60_000 });
    if (!lease || typeof lease !== "object") throw new Error("Missing file run lease");
    expect(await eligibleUserComputerRun(db, scope, true)).toBe(false);
    await app.request(`/api/bots/${bot.id}/user-computer-grant`, {
      method: "PUT", headers: headers(member), body: '{"enabled":true}',
    });
    expect(await eligibleUserComputerRun(db, scope, true)).toBe(true);
    expect(await listUserComputers(db, member)).toHaveLength(0);

    const store = new FakeArtifactStore();
    const registry = createToolRegistry({ attachments: { store, maxBytes: 1 } });
    const context = (userComputer?: Parameters<typeof runTools>[0]["userComputer"]) =>
      runTools({ base: registry, connectors: [], policy: defaultPolicy(), initiator: "person", mode: "always_allow", hasLease: true, userComputer });
    expect(context().visible.has("my_computer_send_file")).toBe(false);
    const live = await fixture.hello(desktop.key, { files: true });
    if (!("type" in live.result) || live.result.type !== "hello-ack") throw new Error("Expected desktop to pair");
    const id = live.result.computerId;
    const userComputer = { id, gateway: userComputerForRun(createHttpUserComputerGateway(fixture.url, key), scope, intent) };
    const tools = context(userComputer);
    expect(tools.visible.has("my_computer_send_file")).toBe(true);
    expect(tools.offered.has("my_computer_send_file")).toBe(false);
    expect(tools.offered.has("my_computer_list_files")).toBe(true);
    await askBeforeChanges(db, member);

    const write = { path: "~/note.txt", mode: "append", encoding: "text", data: "sample" };
    const send = { path: "~/sample.bin" };
    const writeCall = { id: "my_computer_write_file", arguments: write };
    const sendCall = { id: "my_computer_send_file", arguments: send };
    const governed = governedTools({
      db, lease, scope, registry: tools.registry, offered: tools.offered, userComputer,
      gateway: createActionGateway({ audit: createDbAuditStore(db, lease), policies: createDbPolicySource(db), mode: "always_allow" }),
      storedArguments: async (call) => JSON.stringify(call === "write" ? writeCall : sendCall),
    });
    const outgoing: string[] = [];
    live.ws.on("message", (raw) => outgoing.push(String(raw)));
    const approval = await governed.tools.find(({ name }) => name === "tool_call")!.execute(writeCall, { toolCallId: "write" });
    expect(isApprovalPending(approval)).toBe(true);
    expect(outgoing).toEqual([]);

    const response = once(live.ws, "message");
    const pending = governed.tools.find(({ name }) => name === "tool_call")!.execute(sendCall, { toolCallId: "send" });
    const command = JSON.parse(String((await response)[0]));
    expect(command).toMatchObject({ type: "request", request: { type: "files.upload", path: send.path } });
    const payload = Buffer.from([0, 255, 97, 10]);
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const reply = (frame: unknown) => live.ws.send(JSON.stringify({ type: "frame", id: command.id, frame }));
    const ack = once(live.ws, "message");
    reply({ type: "data", seq: 0, chunk: payload.toString("base64") });
    expect(JSON.parse(String((await ack)[0]))).toEqual({ type: "ack", id: command.id, seq: 0 });
    reply({ type: "done", bytes: payload.length, sha256 });
    const artifact = await pending;
    const [row] = await db.select().from(artifacts).where(eq(artifacts.userId, member));
    expect(artifact).toMatchObject({ artifactId: row!.id, sizeBytes: payload.length, name: "sample.bin" });
    expect(row).toMatchObject({ userId: member, botId: bot.id, sourceThreadId: thread.id, sourceRunId: scope.runId, sha256 });
    expect(await app.request(`/api/artifacts/${row!.id}/content`, { headers: headers(owner) })).toMatchObject({ status: 404 });
    const trail = await db.select().from(auditEvents).where(eq(auditEvents.runId, scope.runId));
    expect(trail).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "my_computer_write_file", decision: "ask",
        target: { computerId: id, path: write.path, fileMode: write.mode } }),
      expect.objectContaining({ userId: member, botId: bot.id, action: "user_computer.files.upload",
        target: { computerId: id, path: send.path, fileBytes: String(payload.length), outcome: "completed" } }),
    ]));
    expect(JSON.stringify(trail)).not.toContain(payload.toString("base64"));
    live.ws.terminate();
  });

  test("command opt-out defaults off and only the owner of the granted bot can change it", async () => {
    const bot = await createBot(db, { userId: owner, name: "Command settings bot" });
    const grant = `/api/bots/${bot.id}/user-computer-grant`;
    const update = (url: string, userId: string, data: unknown) => app.request(url, {
      method: "PUT", headers: headers(userId), body: JSON.stringify(data),
    });
    await hidden(await update(`${grant}/commands`, owner, { runWithoutAsking: true }));
    await db.insert(hostBotGrants).values({ userId: member, botId: bot.id });
    await update(grant, member, { enabled: true });
    await hidden(await update(`${grant}/commands`, member, { runWithoutAsking: true }));
    expect(await (await update(grant, owner, { enabled: true })).json()).toEqual({ enabled: true, runWithoutAsking: false });
    const match = and(eq(userComputerGrants.userId, owner), eq(userComputerGrants.botId, bot.id));
    expect(await db.select().from(userComputerGrants).where(match)).toEqual([{ userId: owner, botId: bot.id, runWithoutAsking: false }]);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await (await update(`${grant}/commands`, owner, { runWithoutAsking: true })).json())
        .toEqual({ enabled: true, runWithoutAsking: true });
    }
    const audit = await db.select().from(auditEvents).where(and(
      eq(auditEvents.botId, bot.id), eq(auditEvents.eventType, "user_computer.command_preference_changed"),
    ));
    expect(audit).toEqual([expect.objectContaining({ userId: owner, botId: bot.id, target: { runWithoutAsking: "true" } })]);
    await update(grant, owner, { enabled: false });
    expect(await (await update(grant, owner, { enabled: true })).json()).toEqual({ enabled: true, runWithoutAsking: false });
  });

  test.each(["allowed", "grant revoked", "device revoked", "stale generation", "reply lost"] as const)(
    "two API instances handle desktop forwarding with %s", async (scenario) => {
      const desktop = await device(owner);
      const live = await fixture.hello(desktop.key, { commands: true, parity: true });
      if (!("type" in live.result) || live.result.type !== "hello-ack") throw new Error("Desktop did not pair");
      const computerId = live.result.computerId;
      const match = eq(userComputers.id, computerId);
      const reachedForward = Promise.withResolvers<void>();
      const proceed = Promise.withResolvers<void>();
      const loseReply = new AbortController();
      let forwards = 0;
      const observed: string[] = [];
      live.ws.on("message", (raw) => observed.push(String(raw)));
      const otherSockets = createComputerSockets(db);
      const otherApp = createApp({
        db, auth: socketAppAuth, computerSockets: otherSockets, secretsKey: key,
        computerForwarding: { key, send: async (url, init) => {
          forwards++;
          reachedForward.resolve();
          await proceed.promise;
          return fetch(url, { ...init, signal: AbortSignal.any([init!.signal!, loseReply.signal]) });
        } },
      });
      const other = await computerSocketFixture(db, otherApp, otherSockets, socketAppAuth, origin);
      const cancel = new AbortController();
      try {
        await db.update(userComputers).set({ forwardOrigin: fixture.url }).where(match);
        const bot = await createBot(db, { userId: owner, name: "Forwarded command bot" });
        const thread = await createThread(db, { userId: owner, botId: bot.id });
        const scope = { userId: owner, botId: bot.id, threadId: thread.id, runId: crypto.randomUUID() };
        const executionIntent = ExecutionIntentSchema.parse({
          version: 1, initiator: "person", continuesRoutine: false, admitted: true, userMessages: [],
          resume: null, resumed: [], remote: [],
          bot: { id: bot.id, runtimeKind: "cli", runtimeEndpointUrl: null, instructions: "", modelId: null,
            thinkingLevel: null, reasoningDisplay: "off" },
        });
        await db.insert(runs).values({ id: scope.runId, threadId: thread.id, status: "running", initiator: "person", executionIntent });
        await db.insert(userComputerGrants).values({ userId: owner, botId: bot.id, runWithoutAsking: true });
        const command = createHttpUserComputerGateway(other.url, key).request(scope, computerId, {
          type: "command.run", command: "printf sample",
        }, cancel.signal)[Symbol.asyncIterator]();
        async function nextFrame() {
          let next = await command.next();
          while (!next.done && next.value.type === "working") next = await command.next();
          return next;
        }
        const first = nextFrame();
        // An implementation that replies locally fails here instead of waiting for an unsignalled barrier.
        expect(await Promise.race([reachedForward.promise.then(() => "forwarding"), first])).toBe("forwarding");
        if (scenario === "grant revoked") {
          await db.delete(userComputerGrants).where(and(eq(userComputerGrants.userId, owner), eq(userComputerGrants.botId, bot.id)));
        } else if (scenario === "device revoked") {
          expect((await otherApp.request(`${path}/${computerId}`, { method: "DELETE", headers: headers(owner) })).status).toBe(204);
        } else if (scenario === "stale generation") {
          const replacement = await other.hello(desktop.key, { computerId, commands: true, parity: true });
          expect(replacement.result).toEqual({ type: "hello-ack", computerId });
          replacement.ws.on("message", (raw) => observed.push(String(raw)));
        }
        proceed.resolve();
        if (scenario !== "allowed" && scenario !== "reply lost") {
          expect(await first).toMatchObject({ value: { type: "error", code: scenario === "grant revoked" ? "denied" : "offline" } });
          expect((await command.next()).done).toBe(true);
          expect(observed).toEqual([]);
          return;
        }
        const request = UserComputerFromServerSchema.parse(JSON.parse(String((await once(live.ws, "message"))[0])));
        expect(request).toMatchObject({ type: "request", request: { type: "command.run", confirm: false } });
        if (request.type !== "request") throw new Error("Expected command request");
        const send = (frame: UserComputerFrame) => live.ws.send(JSON.stringify({ type: "frame", id: request.id, frame }));
        const ack = once(live.ws, "message");
        send({ type: "command.started", seq: 0, confirmed: false });
        expect(await first).toMatchObject({ value: { type: "command.started", confirmed: false } });
        if (scenario === "reply lost") {
          loseReply.abort();
          expect(await nextFrame()).toMatchObject({ value: { type: "error", code: "timeout" } });
          expect((await command.next()).done).toBe(true);
          expect(forwards).toBe(1);
          expect(observed.filter((raw) => JSON.parse(raw).type === "request")).toHaveLength(1);
          return;
        }
        const terminal = nextFrame();
        expect(JSON.parse(String((await ack)[0]))).toEqual({ type: "ack", id: request.id, seq: 0 });
        send({ type: "exit", code: 0, truncated: false, durationMs: 1 });
        expect(await terminal).toMatchObject({ value: { type: "exit", code: 0 } });
        expect((await command.next()).done).toBe(true);
      } finally {
        cancel.abort();
        proceed.resolve();
        live.ws.terminate();
        await other.close();
      }
    },
  );

  test("the API rechecks command eligibility, sets confirm from the grant and audits without output", async () => {
    const desktop = await device(owner);
    const live = await fixture.hello(desktop.key, { files: true, commands: true, parity: true });
    if (!("type" in live.result) || live.result.type !== "hello-ack") throw new Error("Desktop did not pair");
    const computerId = live.result.computerId;
    try {
      const bot = await createBot(db, { userId: owner, name: "Command bot" });
      const thread = await createThread(db, { userId: owner, botId: bot.id });
      const scope = { userId: owner, botId: bot.id, threadId: thread.id, runId: crypto.randomUUID() };
      const intent = ExecutionIntentSchema.parse({
        version: 1, initiator: "person", continuesRoutine: false, admitted: true, userMessages: [],
        resume: null, resumed: [], remote: [],
        bot: { id: bot.id, runtimeKind: "cli", runtimeEndpointUrl: null, instructions: "", modelId: null,
          thinkingLevel: null, reasoningDisplay: "off" },
      });
      await db.insert(runs).values({ id: scope.runId, threadId: thread.id, status: "running", initiator: "person", executionIntent: intent });
      const gateway = createHttpUserComputerGateway(fixture.url, key);
      const launch = () => gateway.request(scope, computerId, {
        type: "command.run", command: "printf sample", cwd: "~",
      }, new AbortController().signal)[Symbol.asyncIterator]();
      const sent: string[] = [];
      live.ws.on("message", (raw) => sent.push(String(raw)));
      const ungranted = launch();
      expect(await ungranted.next()).toMatchObject({ value: { type: "error", code: "denied" } });
      expect((await ungranted.next()).done).toBe(true);
      const grant = `/api/bots/${bot.id}/user-computer-grant`;
      const update = (url: string, data: unknown) => app.request(url, {
        method: "PUT", headers: headers(owner), body: JSON.stringify(data),
      });
      expect((await update(grant, { enabled: true })).status).toBe(200);
      for (const executionIntent of [
        { ...intent, continuesRoutine: true }, { ...intent, backgroundWork: true as const },
        { ...intent, bot: { ...intent.bot, runtimeKind: "agui_remote" as const } },
      ]) {
        await db.update(runs).set({ executionIntent }).where(eq(runs.id, scope.runId));
        const command = launch();
        expect(await command.next()).toMatchObject({ value: { type: "error", code: "denied" } });
        expect((await command.next()).done).toBe(true);
      }
      expect(sent).toEqual([]);
      await db.update(runs).set({ executionIntent: intent }).where(eq(runs.id, scope.runId));

      for (const confirm of [true, false]) {
        if (!confirm) expect((await update(`${grant}/commands`, { runWithoutAsking: true })).status).toBe(200);
        const command = launch();
        const onRequest = once(live.ws, "message");
        let result = command.next();
        const request = UserComputerFromServerSchema.parse(JSON.parse(String((await onRequest)[0])));
        if (request.type !== "request") throw new Error("Expected command");
        expect(request.request).toEqual({ type: "command.run", botName: bot.name, command: "printf sample", cwd: "~", confirm });
        const send = (frame: UserComputerFrame) => live.ws.send(JSON.stringify({ type: "frame", id: request.id, frame }));
        let seq = 0;
        const progress = async (frame: UserComputerFrame) => {
          const ack = once(live.ws, "message");
          send(frame);
          expect(await result).toEqual({ done: false, value: frame });
          result = command.next();
          expect(JSON.parse(String((await ack)[0]))).toEqual({ type: "ack", id: request.id, seq: seq++ });
        };
        if (confirm) await progress({ type: "command.waiting", seq });
        await progress({ type: "command.started", seq, confirmed: confirm });
        await progress({ type: "stdout", seq, chunk: "sample stdout omitted from audit" });
        const exit = { type: "exit", code: 7, truncated: false, durationMs: 20 } as const;
        send(exit);
        expect(await result).toEqual({ done: false, value: exit });
        expect((await command.next()).done).toBe(true);
      }
      const audit = await db.select().from(auditEvents).where(eq(auditEvents.runId, scope.runId));
      expect(audit.filter((row) => row.target.outcome === "completed")).toEqual(expect.arrayContaining([true, false].map((confirmed) =>
        expect.objectContaining({ userId: owner, botId: bot.id, intent: "execute", target: {
          computerId, command: "printf sample", cwd: "~", confirmed: String(confirmed),
          exitCode: "7", durationMs: "20", outcome: "completed",
        } }))));
      expect(JSON.stringify(audit)).not.toContain("sample stdout omitted from audit");

      const call = { type: "files.search", path: "~/sample", pattern: "sample" } as const;
      await db.update(runs).set({ executionIntent: { ...intent, continuesRoutine: true } }).where(eq(runs.id, scope.runId));
      const denied = gateway.request(scope, computerId, call, new AbortController().signal)[Symbol.asyncIterator]();
      expect(await denied.next()).toMatchObject({ value: { type: "error", code: "denied" } });
      expect((await denied.next()).done).toBe(true);
      await db.update(runs).set({ executionIntent: intent }).where(eq(runs.id, scope.runId));

      const onSearch = once(live.ws, "message");
      const search = gateway.request(scope, computerId, call, new AbortController().signal)[Symbol.asyncIterator]();
      const response = search.next();
      const searchRequest = UserComputerFromServerSchema.parse(JSON.parse(String((await onSearch)[0])));
      if (searchRequest.type !== "request") throw new Error("Expected search");
      expect(searchRequest.request).toEqual(call);
      const matches = { type: "files.search", count: 1, nextCursor: null, entries: [
        { path: "~/sample/notes.txt", line: 3, text: "sample content omitted from audit" },
      ] } satisfies UserComputerFrame;
      live.ws.send(JSON.stringify({ type: "frame", id: searchRequest.id, frame: matches }));
      expect(await response).toEqual({ done: false, value: matches });
      expect((await search.next()).done).toBe(true);
      const searchAudit = await db.select().from(auditEvents).where(and(
        eq(auditEvents.runId, scope.runId), eq(auditEvents.action, "user_computer.files.search"),
      ));
      expect(searchAudit).toEqual(expect.arrayContaining([expect.objectContaining({
        intent: "read", target: expect.objectContaining({ path: call.path, query: call.pattern, matchCount: "1", outcome: "completed" }),
      })]));
      expect(JSON.stringify(searchAudit)).not.toContain("sample content omitted from audit");
    } finally {
      live.ws.terminate();
    }
  });
  test("screen relay gates requests, passes local consent, excludes content from audit, and closes on cancellation", async () => {
    const desktop = await device(owner);
    const live = await fixture.hello(desktop.key, { screen: true });
    if (!("type" in live.result) || live.result.type !== "hello-ack") throw new Error("Desktop did not pair");
    const computerId = live.result.computerId;
    const bot = await createBot(db, { userId: owner, name: "Screen bot" });
    const thread = await createThread(db, { userId: owner, botId: bot.id });
    const scope = { userId: owner, botId: bot.id, threadId: thread.id, runId: crypto.randomUUID() };
    const intent = ExecutionIntentSchema.parse({
      version: 1, initiator: "person", continuesRoutine: false, admitted: true, userMessages: [],
      resume: null, resumed: [], remote: [],
      bot: { id: bot.id, runtimeKind: "cli", runtimeEndpointUrl: null, instructions: "", modelId: null,
        thinkingLevel: null, reasoningDisplay: "off" },
    });
    await db.insert(runs).values({ id: scope.runId, threadId: thread.id, status: "running", initiator: "person", executionIntent: intent });
    const gateway = createHttpUserComputerGateway(fixture.url, key);
    const capture = { type: "screen.capture" } as const;
    const text = "sample text kept out of the audit";
    const typing = { type: "screen.input", action: { kind: "type", text } } as const;
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPwSJjwHwAEZAI4x/b4VQAAAABJRU5ErkJggg==";
    const grant = `/api/bots/${bot.id}/user-computer-grant`;
    const update = (url: string, data: unknown) => app.request(url, {
      method: "PUT", headers: headers(owner), body: JSON.stringify(data),
    });
    const nextMessage = async () => UserComputerFromServerSchema.parse(JSON.parse(String((await once(live.ws, "message"))[0])));
    const send = (id: string, frame: UserComputerFrame) => {
      live.ws.send(JSON.stringify({ type: "frame", id, frame }));
    };
    try {
      const collect = async (operation: typeof capture | typeof typing) => {
        const items: UserComputerFrame[] = [];
        for await (const frame of gateway.request(scope, computerId, operation, AbortSignal.timeout(5000))) items.push(frame);
        return items;
      };
      expect(await collect(capture)).toEqual([{ type: "error", code: "denied" }]);
      expect((await update(grant, { enabled: true })).status).toBe(200);
      for (const executionIntent of [
        { ...intent, continuesRoutine: true },
        { ...intent, backgroundWork: true as const },
        { ...intent, bot: { ...intent.bot, runtimeKind: "agui_remote" as const } },
      ]) {
        await db.update(runs).set({ executionIntent }).where(eq(runs.id, scope.runId));
        expect(await collect(typing)).toEqual([{ type: "error", code: "denied" }]);
      }
      await db.update(runs).set({ executionIntent: intent }).where(eq(runs.id, scope.runId));

      const captureRequest = nextMessage();
      const images = collect(capture);
      const taking = await captureRequest;
      if (taking.type !== "request") throw new Error("Expected capture");
      expect(taking.request).toEqual({ ...capture, runId: scope.runId, botName: bot.name, confirm: true });
      const imageAck = nextMessage();
      send(taking.id, { type: "screen.image.chunk", seq: 0, chunk: png });
      expect(await imageAck).toEqual({ type: "ack", id: taking.id, seq: 0 });
      send(taking.id, { type: "screen.image", width: 1, height: 1, screenWidth: 1, screenHeight: 1, bytes: 70 });
      expect(await images).toMatchObject([{ type: "screen.image.chunk" }, { type: "screen.image", bytes: 70 }]);

      for (const confirm of [true, false]) {
        if (!confirm) expect((await update(`${grant}/commands`, { runWithoutAsking: true })).status).toBe(200);
        const inputRequest = nextMessage();
        const results = collect(typing);
        const input = await inputRequest;
        if (input.type !== "request") throw new Error("Expected screen input");
        expect(input.request).toEqual({ ...typing, runId: scope.runId, botName: bot.name, confirm });
        let seq = 0;
        const progress = async (frame: UserComputerFrame) => {
          const ack = nextMessage();
          send(input.id, frame);
          expect(await ack).toEqual({ type: "ack", id: input.id, seq: seq++ });
        };
        if (confirm) await progress({ type: "screen.session", state: "waiting" });
        await progress({ type: "screen.session", state: "active" });
        send(input.id, { type: "screen.input" });
        expect((await results).at(-1)).toEqual({ type: "screen.input" });
      }

      const abort = new AbortController();
      const inputRequest = nextMessage();
      const result = gateway.request(scope, computerId, typing, abort.signal)[Symbol.asyncIterator]();
      const reply = result.next();
      const input = await inputRequest;
      if (input.type !== "request") throw new Error("Expected cancellable screen input");
      // Either ordering is valid. Cancellation of the action and closure of its run are separate frames.
      const stopped = new Promise<void>((resolve, reject) => {
        let cancelled = false;
        let ended = false;
        const receive = (raw: unknown) => {
          try {
            const message = UserComputerFromServerSchema.parse(JSON.parse(String(raw)));
            if (message.type === "cancel" && message.id === input.id) cancelled = true;
            if (message.type === "request" && message.request.type === "screen.end") {
              expect(message.request.runId).toBe(scope.runId);
              send(message.id, { type: "screen.session", state: "ended", reason: "stopped" });
              ended = true;
            }
            if (cancelled && ended) {
              live.ws.off("message", receive);
              resolve();
            }
          } catch (error) { reject(error); }
        };
        live.ws.on("message", receive);
      });
      abort.abort();
      await expect(reply).rejects.toMatchObject({ name: "AbortError" });
      await stopped;

      const audit = await db.select().from(auditEvents).where(eq(auditEvents.runId, scope.runId));
      expect(audit).toEqual(expect.arrayContaining([
        expect.objectContaining({ action: "user_computer.screen.capture", intent: "read", target: { computerId, outcome: "completed" } }),
        expect.objectContaining({ action: "user_computer.screen.input", intent: "execute",
          target: { computerId, outcome: "completed", screenAction: "type", characterCount: String(text.length) } }),
      ]));
      expect(JSON.stringify(audit)).not.toContain(text);
      expect(JSON.stringify(audit)).not.toContain(png);
    } finally {
      live.ws.terminate();
    }
  });

});
