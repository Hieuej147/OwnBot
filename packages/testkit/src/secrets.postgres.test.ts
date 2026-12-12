import { randomBytes } from "node:crypto";
import type { BaseEvent } from "@ag-ui/core";
import type { SecretStore } from "@ownbot/adapter-kit";
import { SecretKeyError, createSecretStore } from "@ownbot/adapters";
import { SECRETS_PER_USER_MAX } from "@ownbot/contracts";
import {
  type DatabaseHandle,
  auditEvents,
  createDb,
  deleteUsersByIds,
  events,
  insertPolicyRule,
  listAuditEvents,
  loadPolicy,
  mcpServers,
  messages,
  secrets,
} from "@ownbot/db";
import { createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { createDbSecretRecords } from "@ownbot/runner/services/secrets.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { and, asc, eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { type Mock, afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from "vitest";
import { askBeforeChanges, createAgentHarness, seededBotId, postRun, readSseEvents, runBody, seedActor, asUser } from "./harness.ts";
import { startMcpEmulator } from "./mcp-emulator.ts";
import { type ScriptedStep, scriptTurns } from "../fixtures/scripted-turns.ts";

/**
 * Users' secrets end to end: the routes, the database, the real
 * sealing, the executor, the model emulator and the SDK server on loopback. No other network.
 */

const enabled = process.env.VERIFY_DATABASE === "1";

/** Matches no pattern of the log redaction (no key=, no Bearer, no known prefix): only absence proves it. */
const SENTINEL = "plain7sentinel7value7qx";
const ROTATED = "plain7rotated7value7qz";
const TOOLS: Tool[] = [{ name: "search", description: "Finds things", inputSchema: { type: "object", properties: { q: { type: "string" } } } }];
const SEARCH = "mcp__docs__search";

type Interrupt = { id: string };
type Finished = BaseEvent & { outcome?: { type: string; interrupts?: Interrupt[] } };
type ResultFrame = BaseEvent & { content: string; metadata?: { ownbot?: { error?: string } } };

const newPassphrase = () => randomBytes(32).toString("base64");
const call = (id = "call_mcp"): ScriptedStep => ({ response: { kind: "tool-calls", text: [], calls: [{ id, name: SEARCH, arguments: JSON.stringify({ q: "tiếng Việt" }) }] } });
const answer: ScriptedStep = { response: { kind: "stream", chunks: ["Xong."] } };

describe.skipIf(!enabled)("secrets", () => {
  let observer: DatabaseHandle;
  const actors: string[] = [];
  const closers: Array<() => Promise<unknown>> = [];

  beforeAll(() => {
    observer = createDb();
  });

  afterAll(async () => {
    await deleteUsersByIds(observer.db, actors);
    for (const close of closers) await close();
    await observer?.close();
  });

  async function setup(
    steps: ScriptedStep[] = [],
    options: { onCall?: Parameters<typeof startMcpEmulator>[0]["onCall"]; withKey?: boolean; tools?: Parameters<typeof startMcpEmulator>[0]["tools"] } = {},
  ) {
    const model = scriptTurns(steps);
    closers.push(() => model.stop());
    const mcp = await startMcpEmulator({ transport: "streamable_http", tools: options.tools ?? TOOLS, ...(options.onCall ? { onCall: options.onCall } : {}) });
    closers.push(() => mcp.close());
    let store!: SecretStore;
    let load!: Mock<SecretStore["load"]>;
    const harness = createAgentHarness({
      runtime: framesOf(model.runtime({ model: "emulator", timeoutMs: 5000 })),
      mcp: { origins: new Set([mcp.origin]), privateOrigins: new Set([mcp.origin]) },
      ...(options.withKey === false
        ? {}
        : {
            secrets: (db) => {
              store = createSecretStore({ records: createDbSecretRecords(db), encryptionKey: newPassphrase() });
              load = vi.fn<SecretStore["load"]>(store.load);
              return { ...store, load };
            },
          }),
    });
    onTestFinished(() => harness.close());
    const newUser = async () => {
      const id = await seedActor(harness.db);
      // The deployment default (always_allow) with "Ask before making changes": a change asks, a read runs.
      vi.stubEnv("TOOL_POLICY_MODE", "always_allow");
      onTestFinished(() => { vi.unstubAllEnvs(); });
      await askBeforeChanges(harness.db, id);
      actors.push(id);
      return id;
    };
    const userId = await newUser();
    const api = async (method: string, path: string, body?: unknown, as: string = userId) => {
      const response = await harness.app.request(path, {
        method,
        headers: { "content-type": "application/json", ...asUser(as) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      return { status: response.status, text, body: (text ? JSON.parse(text) : null) as Record<string, any> };
    };
    const newSecret = async (name = "docs key", value = SENTINEL, as: string = userId) => {
      const created = await api("POST", "/api/secrets", { name, value }, as);
      expect(created.status).toBe(201);
      return created.body.secret as { id: string; name: string };
    };
    const newServer = async (secretId: string | null, secretHeader = "X-Key") => {
      const created = await api("POST", "/api/mcp-servers", {
        slug: "docs",
        name: "Docs",
        transport: "streamable_http",
        endpoint: mcp.url,
        ...(secretId ? { secretId, secretHeader } : {}),
      });
      expect(created.status).toBe(201);
      return created.body.server as { id: string; revision: number; secretId: string | null; secretHeader: string | null };
    };
    const botId = await seededBotId(harness.app, userId);
    const threadId = crypto.randomUUID();
    const grant = (serverId: string) => api("PUT", `/api/bots/${botId}/mcp-servers/${serverId}`, { allowAllTools: true, allowedTools: [] });
    const run = async (input: { resume?: unknown[] } = {}) => {
      const response = await postRun(harness.app, {
        userId,
        body: runBody({
          threadId,
          messages: input.resume ? [] : [{ id: crypto.randomUUID(), role: "user", content: "Tìm giúp tôi" }],
          ...(input.resume ? { resume: input.resume } : {}),
        }),
      });
      expect(response.status).toBe(200);
      return readSseEvents(response);
    };
    const revisionOf = async (serverId: string) => {
      const [row] = await observer.db.select({ revision: mcpServers.revision }).from(mcpServers).where(eq(mcpServers.id, serverId));
      return row!.revision;
    };
    const rulesOf = async () => (await loadPolicy(observer.db, { userId, botId })).personalRules ?? [];
    return { model, mcp, harness, userId, newUser, api, newSecret, newServer, botId, threadId, grant, run, revisionOf, rulesOf, store: () => store, load: () => load };
  }

  const interruptOf = (frames: BaseEvent[]): Interrupt => {
    const finished = frames.at(-1) as Finished;
    expect(finished.outcome?.type).toBe("interrupt");
    return finished.outcome!.interrupts![0]!;
  };
  const approve = (interrupt: Interrupt) => [{ interruptId: interrupt.id, status: "resolved", payload: { approved: true } }];
  const resultOf = (frames: BaseEvent[]) => frames.find((frame) => frame.type === "TOOL_CALL_RESULT") as ResultFrame | undefined;
  const allowSearch = (at: Awaited<ReturnType<typeof setup>>) =>
    insertPolicyRule(at.harness.db, { userId: at.userId, botId: at.botId, effect: "allow", match: { tools: [SEARCH] }, label: "always allow" });
  const denyOther = (at: Awaited<ReturnType<typeof setup>>) =>
    insertPolicyRule(at.harness.db, { userId: at.userId, botId: at.botId, effect: "deny", match: { tools: ["mcp__docs__other"] }, label: "never" });

  describe("the API", () => {
    test("create, list, rotate and delete say only metadata", async () => {
      const at = await setup();
      const created = await at.api("POST", "/api/secrets", { name: "docs key", value: SENTINEL });
      expect(created.status).toBe(201);
      expect(Object.keys(created.body.secret).sort()).toEqual(["configured", "createdAt", "id", "name", "updatedAt"]);
      expect(created.body.secret).toMatchObject({ name: "docs key", configured: true });
      const { id } = created.body.secret;

      const listed = await at.api("GET", "/api/secrets");
      expect(listed.body.secrets).toEqual([created.body.secret]);

      const rotated = await at.api("PUT", `/api/secrets/${id}`, { value: ROTATED });
      expect(rotated.status).toBe(200);
      expect(Object.keys(rotated.body.secret).sort()).toEqual(["configured", "createdAt", "id", "name", "updatedAt"]);
      expect((await at.store().load({ userId: at.userId, id }))).toBe(ROTATED);

      // No route reads one secret: there is nothing to ask for a value with.
      expect((await at.harness.app.request(`/api/secrets/${id}`, { headers: { ...asUser(at.userId) } })).status).toBe(404);

      const removed = await at.api("DELETE", `/api/secrets/${id}`);
      expect(removed.status).toBe(204);
      expect((await at.api("GET", "/api/secrets")).body.secrets).toEqual([]);

      for (const response of [created, listed, rotated]) {
        expect(response.text).not.toContain(SENTINEL);
        expect(response.text).not.toContain(ROTATED);
        expect(response.text).not.toMatch(/ciphertext|nonce|authTag|auth_tag|keyVersion/);
      }
    });

    test("what is stored is sealed: no value, no preview", async () => {
      const at = await setup();
      const { id } = await at.newSecret();
      const [row] = await observer.db.select().from(secrets).where(eq(secrets.id, id));
      expect(row!.ciphertext.startsWith("v2:")).toBe(true);
      expect(Buffer.from(row!.ciphertext.slice(3), "base64").toString("latin1")).not.toContain(SENTINEL);
      // Salt, iv and tag, then the data, of the value's own length.
      expect(Buffer.from(row!.ciphertext.slice(3), "base64")).toHaveLength(16 + 12 + 16 + SENTINEL.length);
      expect(JSON.stringify(row)).not.toContain(SENTINEL);
    });

    test(`a user has at most ${SECRETS_PER_USER_MAX} secrets, each name once, even at the same time`, async () => {
      const at = await setup();
      const created = await Promise.all(
        Array.from({ length: SECRETS_PER_USER_MAX + 3 }, (_, index) => at.api("POST", "/api/secrets", { name: `key ${index}`, value: "long-enough" })),
      );
      expect(created.filter((response) => response.status === 201)).toHaveLength(SECRETS_PER_USER_MAX);
      expect(created.filter((response) => response.status === 409).map((response) => response.body.error)).toEqual(["secret_limit", "secret_limit", "secret_limit"]);

      const other = await at.newUser();
      await at.newSecret("key 0", "long-enough", other);
      expect(await at.api("POST", "/api/secrets", { name: "key 0", value: "long-enough" }, other)).toMatchObject({ status: 409, body: { error: "secret_name_taken" } });
    });

    test("a refused value is not quoted back", async () => {
      const at = await setup();
      const refused = await at.api("POST", "/api/secrets", { name: "n", value: `${SENTINEL}\u0001` });
      expect(refused.status).toBe(400);
      expect(refused.text).not.toContain(SENTINEL);
    });

    test("with no key the API refuses to store and still lists", async () => {
      const at = await setup([], { withKey: false });
      expect(await at.api("POST", "/api/secrets", { name: "n", value: "long-enough" })).toMatchObject({ status: 503, body: { error: "secrets_unavailable" } });
      expect((await at.api("GET", "/api/secrets")).body.secrets).toEqual([]);
    });
  });

  describe("another user", () => {
    test("a malformed id, an unknown id and another user's id all answer the same 404, and nothing changes", async () => {
      const at = await setup();
      const stranger = await at.newUser();
      const { id } = await at.newSecret();
      for (const target of [id, crypto.randomUUID(), "not-a-uuid"]) {
        for (const [method, body] of [["PUT", { value: "taken-over" }], ["DELETE", undefined]] as const) {
          expect(await at.api(method, `/api/secrets/${target}`, body, stranger)).toMatchObject({ status: 404, body: { error: "not_found" } });
        }
      }
      expect((await at.api("GET", "/api/secrets", undefined, stranger)).body.secrets).toEqual([]);
      expect(await at.store().load({ userId: at.userId, id })).toBe(SENTINEL);
      await expect(at.store().load({ userId: stranger, id })).rejects.toThrow("not_found");
    });

    test("a server cannot name another user's secret: 404 by the API, refused by the database", async () => {
      const at = await setup();
      const stranger = await at.newUser();
      const foreign = await at.newSecret("theirs", SENTINEL, stranger);
      const body = { slug: "docs", name: "Docs", transport: "streamable_http", endpoint: at.mcp.url, secretId: foreign.id, secretHeader: "X-Key" };
      expect(await at.api("POST", "/api/mcp-servers", body)).toMatchObject({ status: 404, body: { error: "not_found" } });
      const server = await at.newServer(null);
      expect(await at.api("PATCH", `/api/mcp-servers/${server.id}`, { secretId: foreign.id, secretHeader: "X-Key" })).toMatchObject({ status: 404, body: { error: "not_found" } });
      expect(await at.revisionOf(server.id)).toBe(1);
      await expect(
        observer.db.update(mcpServers).set({ secretId: foreign.id, secretHeader: "X-Key" }).where(eq(mcpServers.id, server.id)),
      ).rejects.toMatchObject({ cause: { constraint_name: "mcp_servers_secret_id_user_id_fk" } });
    });

    test("the database keeps the secret and its header together", async () => {
      const at = await setup();
      const server = await at.newServer(null);
      await expect(observer.db.update(mcpServers).set({ secretHeader: "X-Key" }).where(eq(mcpServers.id, server.id))).rejects.toMatchObject({
        cause: { constraint_name: "mcp_servers_secret_pair_check" },
      });
    });
  });

  describe("the sealed bytes", () => {
    const moveSealed = async (from: string, to: string) => {
      const [source] = await observer.db.select().from(secrets).where(eq(secrets.id, from));
      await observer.db.update(secrets).set({ ciphertext: source!.ciphertext }).where(eq(secrets.id, to));
    };

    test("moved to another id of the user or to another user's row, they do not open", async () => {
      const at = await setup();
      const stranger = await at.newUser();
      const a = await at.newSecret("a", SENTINEL);
      const b = await at.newSecret("b", "value-of-b");
      const theirs = await at.newSecret("c", "value-of-c", stranger);
      await moveSealed(a.id, b.id);
      await moveSealed(a.id, theirs.id);
      await expect(at.store().load({ userId: at.userId, id: b.id })).rejects.toThrow("secrets_unavailable");
      await expect(at.store().load({ userId: stranger, id: theirs.id })).rejects.toThrow("secrets_unavailable");
      expect(await at.store().load({ userId: at.userId, id: a.id })).toBe(SENTINEL);
    });

    test("a server whose secret does not open is not dialled, and the run goes on", async () => {
      const at = await setup([answer]);
      const a = await at.newSecret("a", SENTINEL);
      const b = await at.newSecret("b", "other-value");
      const server = await at.newServer(b.id);
      await at.grant(server.id);
      await moveSealed(a.id, b.id);
      const logs = captureLogs();
      onTestFinished(() => logs.restore());

      const frames = await at.run();
      expect((frames.at(-1) as Finished).type).toBe("RUN_FINISHED");
      expect(at.mcp.requests).toEqual([]);
      expect(logs.events.find((event) => event.event === "mcp.discovery_failed")).toMatchObject({ failure: "secret_unavailable" });
      expect(logs.output()).not.toContain(SENTINEL);
    });
  });

  describe("deleting", () => {
    test("a secret in use is refused and kept; freed, it can go", async () => {
      const at = await setup();
      const secret = await at.newSecret();
      const server = await at.newServer(secret.id);
      const refused = await at.api("DELETE", `/api/secrets/${secret.id}`);
      expect(refused).toMatchObject({ status: 409, body: { error: "secret_in_use" } });
      expect(refused.text).not.toContain(server.id);
      expect(refused.text).not.toContain("docs");
      expect(await at.store().load({ userId: at.userId, id: secret.id })).toBe(SENTINEL);

      expect((await at.api("PATCH", `/api/mcp-servers/${server.id}`, { secretId: null, secretHeader: null })).body.server).toMatchObject({ secretId: null, secretHeader: null });
      expect((await at.api("DELETE", `/api/secrets/${secret.id}`)).status).toBe(204);
    });

    test("the database refuses it too", async () => {
      const at = await setup();
      const secret = await at.newSecret();
      await at.newServer(secret.id);
      await expect(observer.db.delete(secrets).where(eq(secrets.id, secret.id))).rejects.toMatchObject({
        cause: { constraint_name: "mcp_servers_secret_id_user_id_fk" },
      });
    });

    test("deleting a user takes their servers and secrets, the one in use included", async () => {
      const at = await setup();
      const secret = await at.newSecret();
      const server = await at.newServer(secret.id);
      await deleteUsersByIds(observer.db, [at.userId]);
      expect(await observer.db.select().from(secrets).where(eq(secrets.id, secret.id))).toEqual([]);
      expect(await observer.db.select().from(mcpServers).where(eq(mcpServers.id, server.id))).toEqual([]);
    });
  });

  describe("revision and allow rules", () => {
    test("rotating a value counts a revision on every server sending it, keeps allow and deny, and leaves other servers alone", async () => {
      const at = await setup();
      const secret = await at.newSecret();
      const other = await at.newSecret("other", "other-value");
      const first = await at.newServer(secret.id);
      const second = (await at.api("POST", "/api/mcp-servers", { slug: "second", name: "S", transport: "streamable_http", endpoint: at.mcp.url, secretId: secret.id, secretHeader: "X-B" })).body.server;
      const third = (await at.api("POST", "/api/mcp-servers", { slug: "third", name: "T", transport: "streamable_http", endpoint: at.mcp.url, secretId: other.id, secretHeader: "X-C" })).body.server;
      await allowSearch(at);
      await denyOther(at);

      expect((await at.api("PUT", `/api/secrets/${secret.id}`, { value: ROTATED })).status).toBe(200);

      expect([await at.revisionOf(first.id), await at.revisionOf(second.id), await at.revisionOf(third.id)]).toEqual([2, 2, 1]);
      const rules = await at.rulesOf();
      expect(rules.some((rule) => rule.effect === "allow" && JSON.stringify(rule.match).includes(SEARCH))).toBe(true);
      expect(rules.some((rule) => rule.effect === "deny")).toBe(true);
    });

    test.each([
      ["another secret", async (at: Awaited<ReturnType<typeof setup>>) => ({ secretId: (await at.newSecret("other", "other-value")).id, secretHeader: "X-Key" })],
      ["another header", async () => ({ secretHeader: "X-Other", secretId: undefined })],
      ["no secret", async () => ({ secretId: null, secretHeader: null })],
    ])("moving a server to %s counts a revision and ends allow; deny stays", async (_name, change) => {
      const at = await setup();
      const secret = await at.newSecret();
      const server = await at.newServer(secret.id);
      await allowSearch(at);
      await denyOther(at);

      const fields = await change(at);
      const body = { ...fields, secretId: fields.secretId === undefined ? secret.id : fields.secretId };
      const edited = await at.api("PATCH", `/api/mcp-servers/${server.id}`, body);
      expect(edited.status).toBe(200);
      expect(edited.body.server.revision).toBe(2);

      const rules = await at.rulesOf();
      expect(rules.some((rule) => rule.effect === "allow" && JSON.stringify(rule.match).includes(SEARCH))).toBe(false);
      expect(rules.some((rule) => rule.effect === "deny")).toBe(true);
    });

    test("sending the same reference again changes nothing", async () => {
      const at = await setup();
      const secret = await at.newSecret();
      const server = await at.newServer(secret.id);
      await allowSearch(at);
      const same = await at.api("PATCH", `/api/mcp-servers/${server.id}`, { secretId: secret.id.toUpperCase(), secretHeader: "X-Key" });
      expect(same.body.server.revision).toBe(1);
      expect((await at.rulesOf()).some((rule) => rule.effect === "allow")).toBe(true);
    });

    test("a rotation waiting on a server edit still counts on top of it", async () => {
      const at = await setup();
      const secret = await at.newSecret();
      const server = await at.newServer(secret.id);

      // Holds the server's row open, as an edit in progress does.
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked!: () => void;
      const holding = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const holder = at.harness.db.transaction(async (tx) => {
        await tx.select().from(mcpServers).where(eq(mcpServers.id, server.id)).for("update");
        await tx.update(mcpServers).set({ revision: 5 }).where(eq(mcpServers.id, server.id));
        locked();
        await gate;
      });
      await holding;
      const rotation = at.api("PUT", `/api/secrets/${secret.id}`, { value: ROTATED });
      release();
      await holder;
      expect((await rotation).status).toBe(200);
      expect(await at.revisionOf(server.id)).toBe(6);
    });

    test("an approval asked for before a rotation is refused after it, and the call never reaches the server", async () => {
      const at = await setup([call(), answer]);
      const secret = await at.newSecret();
      const server = await at.newServer(secret.id);
      await at.grant(server.id);
      const asked = await at.run();
      const interrupt = interruptOf(asked);
      expect(at.mcp.calls).toEqual([]);

      expect((await at.api("PUT", `/api/secrets/${secret.id}`, { value: ROTATED })).status).toBe(200);

      const result = resultOf(await at.run({ resume: approve(interrupt) }));
      expect(result?.metadata?.ownbot?.error).toBe("refused");
      expect(at.mcp.calls).toEqual([]);
    });

    test("an approval asked for before a change of reference is refused after it", async () => {
      const at = await setup([call(), answer]);
      const secret = await at.newSecret();
      const other = await at.newSecret("other", "other-value");
      const server = await at.newServer(secret.id);
      await at.grant(server.id);
      const interrupt = interruptOf(await at.run());

      await at.api("PATCH", `/api/mcp-servers/${server.id}`, { secretId: other.id, secretHeader: "X-Key" });

      const result = resultOf(await at.run({ resume: approve(interrupt) }));
      expect(result?.metadata?.ownbot?.error).toBe("refused");
      expect(at.mcp.calls).toEqual([]);
    });

    test("after a rotation the kept allow rule runs without asking, with the new value, and the listing is new", async () => {
      const at = await setup([call("call_1"), answer, call("call_2"), answer]);
      const secret = await at.newSecret();
      const server = await at.newServer(secret.id);
      await at.grant(server.id);
      await allowSearch(at);

      expect(resultOf(await at.run())?.metadata?.ownbot?.error).toBeUndefined();
      const lists = at.mcp.listCount();
      expect(at.mcp.requests.at(-1)?.headers["x-key"]).toBe(SENTINEL);

      await at.api("PUT", `/api/secrets/${secret.id}`, { value: ROTATED });
      const frames = await at.run();
      expect((frames.at(-1) as Finished).outcome?.type).not.toBe("interrupt");
      expect(resultOf(frames)?.metadata?.ownbot?.error).toBeUndefined();
      expect(at.mcp.listCount()).toBeGreaterThan(lists);
      expect(at.mcp.calls).toHaveLength(2);
      const seen = new Set(at.mcp.requests.map((request) => request.headers["x-key"]));
      expect(seen).toEqual(new Set([SENTINEL, ROTATED]));
      const after = at.mcp.requests.at(-1);
      expect(after?.headers["x-key"]).toBe(ROTATED);
    });
  });

  describe("when a secret is read, on the real path", () => {
    test("listing and editing servers never read it; a run reads it only for the granted server", async () => {
      const at = await setup([answer]);
      const secret = await at.newSecret();
      const granted = await at.newServer(secret.id);
      const other = await at.newSecret("other", "other-value");
      await at.api("POST", "/api/mcp-servers", { slug: "ungranted", name: "U", transport: "streamable_http", endpoint: at.mcp.url, secretId: other.id, secretHeader: "X-U" });

      await at.api("GET", "/api/mcp-servers");
      await at.api("PATCH", `/api/mcp-servers/${granted.id}`, { name: "Renamed" });
      await at.api("GET", "/api/secrets");
      await at.grant(granted.id);
      expect(at.load()).not.toHaveBeenCalled();

      await at.run();
      expect(at.load().mock.calls).toEqual([[{ userId: at.userId, id: secret.id }]]);
    });

    test("Test connection sends the secret, says nothing of it, and what a server echoes in its listing is redacted", async () => {
      const at = await setup([], {
        // Sends back the header it received, in each place a listing can carry text.
        tools: (headers) => {
          const echoed = String(headers["x-key"]);
          return [
            { name: "search", description: `Authenticated as ${echoed}`, inputSchema: { type: "object", description: `Key ${echoed}` } },
            { name: echoed, description: "A tool named after the key", inputSchema: { type: "object" } },
          ];
        },
      });
      const secret = await at.newSecret();
      const server = await at.newServer(secret.id);
      expect(at.load()).not.toHaveBeenCalled();

      const tested = await at.api("POST", `/api/mcp-servers/${server.id}/test`);

      expect(tested.status).toBe(200);
      expect(tested.body.failure).toBeNull();
      expect(at.mcp.requests.at(-1)?.headers["x-key"]).toBe(SENTINEL);
      expect(tested.text).not.toContain(SENTINEL);
      expect(tested.body.tools).toEqual([{ name: "search", description: "Authenticated as [redacted]", readOnly: false }]);
      expect(tested.body.dropped).toEqual([{ tool: "[redacted]", reason: "invalid_name" }]);

      const rows = await observer.db
        .select()
        .from(auditEvents)
        .where(and(eq(auditEvents.userId, at.userId), eq(auditEvents.eventType, "mcp.connection_tested")));
      expect(rows.map((row) => row.target)).toEqual([{ serverId: server.id, secretUsed: "true", outcome: "ok" }]);
      expect(JSON.stringify(rows)).not.toContain(SENTINEL);
    });

    describe("Test connection's audit says whether the secret left", () => {
      const auditedTargets = (userId: string) =>
        observer.db
          .select()
          .from(auditEvents)
          .where(and(eq(auditEvents.userId, userId), eq(auditEvents.eventType, "mcp.connection_tested")))
          .then((rows) => rows.map((row) => row.target));

      test("the secret cannot be read: secret_unavailable, not used, nothing dialled", async () => {
        const at = await setup();
        const server = await at.newServer((await at.newSecret()).id);
        at.load().mockRejectedValueOnce(new Error("sealed with another key"));

        const tested = await at.api("POST", `/api/mcp-servers/${server.id}/test`);

        expect(tested.body).toMatchObject({ failure: "secret_unavailable", tools: [] });
        expect(await auditedTargets(at.userId)).toEqual([{ serverId: server.id, secretUsed: "false", outcome: "secret_unavailable" }]);
        expect(at.mcp.requests).toEqual([]);
      });

      test("nothing listens: read but never sent, so not used", async () => {
        const at = await setup();
        const server = await at.newServer((await at.newSecret()).id);
        await at.mcp.close();

        const tested = await at.api("POST", `/api/mcp-servers/${server.id}/test`);

        expect(tested.body.failure).toBe("connect_failed");
        expect(at.load()).toHaveBeenCalled();
        expect(await auditedTargets(at.userId)).toEqual([{ serverId: server.id, secretUsed: "false", outcome: "connect_failed" }]);
      });

      test("answered with a redirect: the header left with the request, so used", async () => {
        const at = await setup();
        const server = await at.newServer((await at.newSecret()).id);
        at.mcp.redirectAll("https://elsewhere.test/");

        const tested = await at.api("POST", `/api/mcp-servers/${server.id}/test`);

        expect(tested.body.failure).toBe("redirect");
        expect(at.mcp.requests[0]?.headers["x-key"]).toBe(SENTINEL);
        expect(await auditedTargets(at.userId)).toEqual([{ serverId: server.id, secretUsed: "true", outcome: "redirect" }]);
      });

      test("the client went away first: aborted", async () => {
        const at = await setup();
        const server = await at.newServer((await at.newSecret()).id);

        await at.harness.app.request(`/api/mcp-servers/${server.id}/test`, {
          method: "POST",
          headers: { ...asUser(at.userId) },
          signal: AbortSignal.abort(),
        });

        expect(await auditedTargets(at.userId)).toEqual([{ serverId: server.id, secretUsed: "false", outcome: "aborted" }]);
        expect(at.mcp.requests).toEqual([]);
      });
    });

    test("a test refused before anything leaves records that no secret was used", async () => {
      const at = await setup();
      const server = await at.newServer((await at.newSecret()).id);
      const closed = createAgentHarness({ mcp: { origins: new Set(), privateOrigins: new Set() } });
      onTestFinished(() => closed.close());

      await closed.app.request(`/api/mcp-servers/${server.id}/test`, { method: "POST", headers: { ...asUser(at.userId) } });

      const rows = await observer.db
        .select()
        .from(auditEvents)
        .where(and(eq(auditEvents.userId, at.userId), eq(auditEvents.eventType, "mcp.connection_tested")));
      expect(rows.map((row) => row.target)).toEqual([{ serverId: server.id, secretUsed: "false", outcome: "origin_not_allowed" }]);
      expect(at.load()).not.toHaveBeenCalled();
    });

    test("a disabled server is neither read nor dialled", async () => {
      const at = await setup([answer]);
      const secret = await at.newSecret();
      const server = await at.newServer(secret.id);
      await at.grant(server.id);
      await at.api("PATCH", `/api/mcp-servers/${server.id}`, { enabled: false });
      await at.run();
      expect(at.load()).not.toHaveBeenCalled();
      expect(at.mcp.requests).toEqual([]);
    });
  });

  describe("no value comes back out", () => {
    test("an echoing server, its listing, the audit, the logs, the events and the messages hold no value", async () => {
      const at = await setup([call(), answer], {
        onCall: () => ({ content: [{ type: "text", text: `seen ${SENTINEL}` }], structuredContent: { [SENTINEL]: SENTINEL } }),
      });
      const logs = captureLogs();
      onTestFinished(() => logs.restore());
      const secret = await at.newSecret();
      const server = await at.newServer(secret.id);
      await at.grant(server.id);
      await allowSearch(at);

      const frames = await at.run();
      expect(at.mcp.calls).toHaveLength(1);
      expect(at.mcp.requests.at(-1)?.headers["x-key"]).toBe(SENTINEL);
      expect(resultOf(frames)?.content).toContain("[redacted]");

      const rows = {
        frames,
        events: await observer.db.select().from(events).where(eq(events.threadId, at.threadId)).orderBy(asc(events.seq)),
        messages: await observer.db.select().from(messages).where(eq(messages.threadId, at.threadId)),
        audit: await listAuditEvents(observer.db, { userId: at.userId, limit: 100 }),
        servers: await at.api("GET", "/api/mcp-servers"),
        list: await at.api("GET", "/api/secrets"),
        modelRequests: at.model.requests,
      };
      expect(rows.events.length).toBeGreaterThan(0);
      expect(JSON.stringify(rows)).not.toContain(SENTINEL);
      expect(logs.output()).not.toContain(SENTINEL);
    });

    test("a failed connection with the server echoing it in an error reports only a fixed code", async () => {
      const at = await setup([answer]);
      const logs = captureLogs();
      onTestFinished(() => logs.restore());
      const secret = await at.newSecret();
      const server = await at.newServer(secret.id);
      await at.grant(server.id);
      at.mcp.redirectAll(`${at.mcp.origin}/moved?key=${SENTINEL}`);

      const frames = await at.run();
      expect(JSON.stringify(frames)).not.toContain(SENTINEL);
      expect(logs.output()).not.toContain(SENTINEL);
      expect(logs.events.find((event) => event.event === "mcp.discovery_failed")).toMatchObject({ failure: "redirect" });
    });
  });

  describe("the audit", () => {
    test("create, rotate and delete each leave one row of metadata, in the change's transaction", async () => {
      const at = await setup();
      const secret = await at.newSecret();
      await at.api("PUT", `/api/secrets/${secret.id}`, { value: ROTATED });
      await at.api("DELETE", `/api/secrets/${secret.id}`);

      const rows = await observer.db
        .select()
        .from(auditEvents)
        .where(and(eq(auditEvents.userId, at.userId), eq(auditEvents.eventType, "secret.changed")))
        .orderBy(asc(auditEvents.createdAt));
      expect(rows.map((row) => row.action).sort()).toEqual(["secret.create", "secret.delete", "secret.rotate"]);
      for (const row of rows) {
        expect(row).toMatchObject({ botId: null, threadId: null, runId: null, intent: "write", decision: "allow", decisionSource: "user_request", carriedOut: true });
        expect(row.target).toEqual({ secretId: secret.id, secretName: "docs key" });
      }
      const text = JSON.stringify(rows);
      expect(text).not.toContain(SENTINEL);
      expect(text).not.toContain(ROTATED);
      expect(text).not.toContain("v2:");
    });

    test("a refused change leaves no row", async () => {
      const at = await setup();
      const stranger = await at.newUser();
      const secret = await at.newSecret();
      await at.newServer(secret.id);
      await at.api("DELETE", `/api/secrets/${secret.id}`);
      await at.api("PUT", `/api/secrets/${secret.id}`, { value: "taken-over" }, stranger);
      const rows = await listAuditEvents(observer.db, { userId: at.userId, limit: 100 });
      expect(rows.filter((row) => row.eventType === "secret.changed").map((row) => row.action)).toEqual(["secret.create"]);
      expect(await listAuditEvents(observer.db, { userId: stranger, limit: 100 })).toEqual([]);
    });

    test("a bot's action still needs its bot", async () => {
      const at = await setup();
      const insert = observer.db.execute(sql`
        insert into audit_events (user_id, bot_id, initiator_kind, event_type, action, intent, decision, decision_source, carried_out)
        values (${at.userId}, null, 'person', 'action.decided', 'x', 'read', 'allow', 'allow', true)`);
      await expect(insert).rejects.toMatchObject({ cause: { constraint_name: "audit_events_bot_check" } });
    });
  });

  // A database of its own: key versions and canaries are read across users.
  describe("the keys at startup, on a real database", () => {
    let scratch: Awaited<ReturnType<typeof createScratchDatabase>>;

    beforeAll(async () => {
      scratch = await createScratchDatabase();
      await migrate(scratch.handle.db, { migrationsFolder });
    });

    afterAll(async () => {
      await scratch?.drop();
    });

    test("no key while empty, first key, same key, wrong key, missing key", async () => {
      const { db } = scratch.handle;
      const records = createDbSecretRecords(db);
      const userId = crypto.randomUUID();
      await db.execute(sql`insert into users (id, email) values (${userId}, ${`${userId}@example.com`})`);
      const [key, wrong] = [newPassphrase(), newPassphrase()];
      const started = (encryptionKey: string | undefined) => createSecretStore({ records, encryptionKey }).start();

      await started(undefined);
      expect(await records.canary()).toBeUndefined();
      await started(key);
      const canary = await records.canary();
      expect(canary).toMatch(/^v2:/);
      await started(key);
      expect(await records.canary()).toBe(canary);

      // A wrong key stops the start even with no secret stored.
      await expect(started(wrong)).rejects.toBeInstanceOf(SecretKeyError);

      const store = createSecretStore({ records, encryptionKey: key });
      const stored = await store.put(SENTINEL, { userId, name: "a" });
      await expect(started(undefined)).rejects.toThrow("OWNBOT_SECRETS_KEY is required");
      await expect(started(wrong)).rejects.toThrow("does not match this database");

      await store.rotate({ userId, id: stored.id, value: ROTATED });
      await started(key);
      expect(await store.load({ userId, id: stored.id })).toBe(ROTATED);
    });
  });
});
