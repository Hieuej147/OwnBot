import { expect, test } from "vitest";
import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { FakeArtifactStore } from "@ownbot/adapters";
import { createApp } from "@ownbot/server";
import { A2UI_ACTIVITY, A2UI_CATALOG, A2uiActionResponseSchema, A2uiSurfaceSchema, ThreadHistoryResponseSchema, UI_SHOWN_NOTE, UiShowResultSchema, readA2uiActivity, readA2uiSurfaceInput, readRichUiPreview, richUiSurfaceHeader } from "@ownbot/contracts";
import { compareProjection, projectMessages } from "@ownbot/core";
import { appendMessages, artifacts, createBot, createDb, createThread, events, externalEffects, getRunForThreadUser, hostBotGrants, listAuditEvents, loadMessages, loadThreadEvents, type Db } from "@ownbot/db";
import { createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { createCliRuntime } from "@ownbot/runner/executor/cli-runtime.ts";
import { runtimeMessages } from "@ownbot/runner/executor/run-input.ts";
import { argumentsFingerprint } from "@ownbot/runner/tools/fingerprint.ts";
import { createAppAuth } from "../../../apps/server/src/auth/app-auth.ts";
import { parseAuthSettings } from "../../../apps/server/src/auth/settings.ts";
import { asUser, postRun, readSseEvents, runBody, seedActor, signInAs } from "./harness.ts";
import { TEST_AUTH_ENV } from "./test-auth-env.ts";

const enabled = process.env.VERIFY_DATABASE === "1";
const comparison = {
  template: "comparison", summary: "Quartz wins the comparison.",
  data: { title: "Display details", columns: ["Score"], items: [{ label: "Quartz", values: ["100"] }] },
};
const page = { title: "Calculator", summary: "Quartz calculator.", html: "<!doctype html><h1>Private page payload</h1>" };

test.skipIf(!enabled)("persists updates and a tombstone on the original surface across runs", async () => {
  const scratch = await createScratchDatabase();
  const { db } = scratch.handle;
  try {
    await migrate(db, { migrationsFolder });
    const owner = await seedActor(db);
    await signInAs(db, owner, "owner");
    const bot = await createBot(db, { userId: owner, name: "Planner", provider: "claude" });
    const thread = await createThread(db, { userId: owner, botId: bot.id });
    const scope = { userId: owner, threadId: thread.id };
    const form = {
      summary: "Choose a plan.", data: { label: "Choose Plan A" }, components: [
        { id: "root", component: "Button", child: "label", action: { event: { name: "choose_plan" } } },
        { id: "label", component: "Text", text: { path: "/label" } },
      ],
    };
    let next: { name: string; args: Record<string, unknown> };
    const auth = createAppAuth(db, parseAuthSettings(TEST_AUTH_ENV, () => {}));
    const app = createApp({ db, auth, durable: false, cliRuntime: () => createCliRuntime({
      provider: "claude",
      async start({ tools }) {
        return {
          async *turn() { await tools.call(next.name, next.args); yield { type: "done" } as const; },
          answerPermission: async () => {}, close: async () => {},
        };
      },
    }) });
    const run = async (name: string, args: Record<string, unknown>) => {
      next = { name, args };
      const response = await postRun(app, { userId: owner, botId: bot.id, body: runBody({ threadId: thread.id,
        messages: [{ id: crypto.randomUUID(), role: "user", content: `Call ${name}.` }],
      }) });
      const frames = await readSseEvents(response);
      expect(frames.at(-1)?.type).toBe("RUN_FINISHED");
      return JSON.parse((frames.find(({ type }) => type === "TOOL_CALL_RESULT") as unknown as { content: string }).content);
    };
    const { surfaceId } = UiShowResultSchema.parse(await run("ui_show", form));
    const get = async (path: string) => (await app.request(`/api/threads/${thread.id}/${path}`, { headers: asUser(owner) })).json();
    const loadSurface = async () => A2uiSurfaceSchema.parse(await get(`surfaces/${surfaceId}`));
    const loadHistory = async () => ThreadHistoryResponseSchema.parse(await get("messages")).messages.flatMap(({ surfaces }) => surfaces ?? []);
    const original = await loadSurface();
    const changes = { surfaceId, expectedRevision: 1, dataUpdates: [{ path: "/label", value: "Choose Plan B" }], summary: "Plan B is ready." };
    expect(await run("ui_update", changes)).toEqual({ surfaceId, revision: 2, status: "shown", note: UI_SHOWN_NOTE });
    const updated = await loadSurface();
    expect(updated).toMatchObject({ revision: 2, anchorMessageId: original.anchorMessageId, toolCallId: original.toolCallId });
    expect(readA2uiSurfaceInput(updated)).toMatchObject({ data: { label: "Choose Plan B" } });
    expect(await loadHistory()).toEqual([richUiSurfaceHeader(updated)]);
    expect(await run("ui_update", changes)).toMatchObject({ code: "revision_conflict" });

    expect(await run("ui_close", { surfaceId, expectedRevision: 2 })).toEqual({ surfaceId, revision: 3, status: "closed" });
    const closed = await loadSurface();
    expect(closed).toMatchObject({ closed: true, revision: 3, summary: "Plan B is ready.",
      a2ui_operations: [{ version: "v0.9", deleteSurface: { surfaceId } }],
    });
    expect(await loadHistory()).toEqual([richUiSurfaceHeader(closed)]);
    const stored = await loadThreadEvents(db, scope);
    expect(projectMessages(stored).find(({ id }) => id === original.anchorMessageId)?.surfaces).toEqual([closed]);
    expect(compareProjection(stored, await loadMessages(db, scope)).problems).toEqual([]);
    const action = await app.request(`/api/threads/${thread.id}/surfaces/${surfaceId}/actions`, {
      method: "POST", headers: { ...asUser(owner), "content-type": "application/json" },
      body: JSON.stringify({ revision: 3, componentId: "root", actionId: "choose_plan", values: {}, idempotencyKey: crypto.randomUUID() }),
    });
    expect(action.status).toBe(409);
    expect(await action.json()).toEqual({ error: "stale_surface" });
  } finally { await scratch.drop(); }
});

test.skipIf(!enabled)("commits one admitted A2UI action across simultaneous requests", async () => {
  const scratch = await createScratchDatabase();
  const { db } = scratch.handle;
  try {
    await migrate(db, { migrationsFolder });
    const owner = await seedActor(db);
    const member = await seedActor(db);
    await signInAs(db, owner, "owner");
    const bot = await createBot(db, { userId: owner, name: "Library bot", provider: "claude" });
    await db.insert(hostBotGrants).values({ userId: member, botId: bot.id });
    const thread = await createThread(db, { userId: owner, botId: bot.id });
    const other = await createThread(db, { userId: owner, botId: bot.id });
    const scope = { userId: owner, threadId: thread.id };
    const surfaceId = crypto.randomUUID();
    const toolCallId = crypto.randomUUID();
    let parentId: string | null = null;
    for (const revision of [1, 2]) {
      const anchorMessageId = crypto.randomUUID();
      await appendMessages(db, { ...scope, parentId, createdAt: new Date(), messages: [{ id: anchorMessageId, role: "assistant", content: {
        text: "", surfaces: [{ surfaceId, revision, anchorMessageId, toolCallId, catalogId: A2UI_CATALOG, catalogRevision: 1,
          schemaVersion: "0.9.1", botName: bot.name, summary: "Choose a topic.", a2ui_operations: [
            { version: "v0.9", createSurface: { surfaceId, catalogId: A2UI_CATALOG } },
            { version: "v0.9", updateComponents: { surfaceId, components: [
              { id: "root", component: "Column", children: ["topic", "send"] },
              { id: "topic", component: "TextField", label: "Topic", value: { path: "/topic" } },
              { id: "send", component: "Button", child: "label", action: { event: { name: "suggest_books", context: {
                topic: { path: "/topic" }, shelf: { path: "/shelf" },
              } } } },
              { id: "label", component: "Text", text: "Suggest books" },
            ] } },
            { version: "v0.9", updateDataModel: { surfaceId, path: "/", value: { topic: "", shelf: revision, omitted: "Unselected draft" } } },
          ] }],
      } }] });
      parentId = anchorMessageId;
    }

    const auth = createAppAuth(db, parseAuthSettings(TEST_AUTH_ENV, () => {}));
    const app = createApp({ db, auth });
    const click = { componentId: "send", actionId: "suggest_books", revision: 2, values: { topic: "Architecture" }, idempotencyKey: crypto.randomUUID() };
    const post = (body = click, user = owner, threadId = thread.id) => app.request(`/api/threads/${threadId}/surfaces/${surfaceId}/actions`, {
      method: "POST", headers: { ...asUser(user), "content-type": "application/json" }, body: JSON.stringify(body),
    });
    expect((await post(click, member)).status).toBe(404);
    expect((await post(click, owner, other.id)).status).toBe(404);
    const stale = await post({ ...click, revision: 1 });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "stale_surface" });
    const replies = await Promise.all([post(), post()]);
    expect(replies.map(({ status }) => status)).toEqual([202, 202]);
    const [accepted, duplicate] = await Promise.all(replies.map(async (reply) => A2uiActionResponseSchema.parse(await reply.json())));
    expect(accepted).toEqual(duplicate);
    const runId = accepted!.runId;
    expect(await getRunForThreadUser(db, { ...scope, runId })).toMatchObject({ status: "queued", initiator: "person", executionIntent: { webChat: true } });
    const busy = await post({ ...click, idempotencyKey: crypto.randomUUID() });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toEqual({ error: "thread_busy" });
    const changed = await post({ ...click, values: { topic: "Painting" } });
    expect(changed.status).toBe(409);
    expect(await changed.json()).toEqual({ error: "idempotency_conflict" });
    const transcript = runtimeMessages(await loadMessages(db, scope)).filter(({ role }) => role === "user");
    expect(transcript).toHaveLength(1);
    expect(JSON.parse(transcript[0]!.text ?? "")).toEqual({ type: "a2ui_action", action: "suggest_books", componentId: "send", surfaceId,
      revision: 2, label: "Suggest books", context: { topic: "Architecture", shelf: 2 } });
    const audit = await listAuditEvents(db, { userId: owner, run: { threadId: thread.id, runId }, tool: "a2ui.submit" });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ target: { surfaceId, surfaceRevision: "2", surfaceAction: "suggest_books", outcome: "admitted" } });
    expect(JSON.stringify(audit)).not.toContain("Architecture");
    expect((await loadThreadEvents(db, scope)).filter(({ type }) => type === "RUN_STARTED")).toHaveLength(1);
  } finally { await scratch.drop(); }
});

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** Pause the actual database transaction either immediately before or just after its commit. */
function stopAtCommit(db: Db, phase: "before" | "after") {
  const reached = latch();
  const stop = latch();
  const terminate = async () => {
    reached.resolve();
    await stop.promise;
    throw new Error("Fixture worker stopped at the surface commit");
  };
  const guarded = new Proxy(db, {
    get(target, method, receiver) {
      if (method !== "transaction") return Reflect.get(target, method, receiver);
      return async (write: Parameters<Db["transaction"]>[0]) => {
        let includesSurface = false;
        const result = await target.transaction(async (tx) => {
          const watched = new Proxy(tx, {
            get(tr, property, proxy) {
              if (property !== "insert") return Reflect.get(tr, property, proxy);
              return (table: typeof events) => {
                const insert = tr.insert(table);
                if (table !== events) return insert;
                return new Proxy(insert, {
                  get(builder, key, builderProxy) {
                    if (key !== "values") return Reflect.get(builder, key, builderProxy);
                    return (rows: Array<typeof events.$inferInsert>) => {
                      includesSurface ||= Array.isArray(rows) && rows.some((row) => row.type === "ACTIVITY_SNAPSHOT");
                      return builder.values(rows);
                    };
                  },
                });
              };
            },
          });
          const value = await write(watched);
          if (includesSurface && phase === "before") await terminate();
          return value;
        });
        if (includesSurface && phase === "after") await terminate();
        return result;
      };
    },
  });
  return { db: guarded, reached: reached.promise, stop: stop.resolve };
}

test.skipIf(!enabled).each([
  ["before", "ui_show"], ["after", "ui_show"], ["before", "html_render"], ["after", "html_render"],
] as const)(
  "a CLI worker stopped %s commit of %s can only leave the result, surface and any owned artifact together",
  async (phase, tool) => {
    const args = tool === "html_render" ? page : comparison;
    const scratch = await createScratchDatabase();
    const db = scratch.handle.db;
    const worker = createDb(scratch.url);
    const barrier = stopAtCommit(worker.db, phase);
    try {
      await migrate(db, { migrationsFolder });
      const owner = await seedActor(db);
      const member = await seedActor(db);
      const other = await seedActor(db);
      await signInAs(db, owner, "owner");
      await signInAs(db, other, "admin");
      const auth = createAppAuth(db, parseAuthSettings(TEST_AUTH_ENV, () => {}));
      const bot = await createBot(db, { userId: owner, name: "Comparison bot", provider: "claude" });
      await db.insert(hostBotGrants).values({ userId: member, botId: bot.id });
      const threadId = crypto.randomUUID();
      const runId = crypto.randomUUID();
      const scope = { userId: owner, threadId };
      const artifactStore = new FakeArtifactStore();
      const app = createApp({ db: barrier.db, auth, artifactStore, durable: false, cliRuntime: () => createCliRuntime({
        provider: "claude",
        async start({ tools }) {
          expect(tools.list.some(({ name }) => name === tool)).toBe(true);
          return {
            async *turn() {
              await tools.call(tool, args);
              yield { type: "done" } as const;
            },
            answerPermission: async () => {},
            close: async () => {},
          };
        },
      }) });
      const run = await postRun(app, { userId: owner, botId: bot.id, body: runBody({
        runId, threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: "Compare the choices." }],
      }) });
      const streamed = readSseEvents(run);
      await Promise.race([barrier.reached, streamed.then(() => { throw new Error("The run ended before reaching its surface commit"); })]);
      const types = () => loadThreadEvents(db, scope).then((stored) => stored
        .map(({ type }) => type).filter((type) => ["TOOL_CALL_RESULT", "ACTIVITY_SNAPSHOT"].includes(type)));
      expect(await types()).toEqual(phase === "after" ? ["TOOL_CALL_RESULT", "ACTIVITY_SNAPSHOT"] : []);
      const owned = await db.select().from(artifacts).where(eq(artifacts.userId, owner));
      expect(owned).toHaveLength(tool === "html_render" && phase === "after" ? 1 : 0);
      barrier.stop();
      const frames = await streamed;
      // The unconfirmed surface never leaves; its transient preview is taken down.
      expect(frames.some((frame) => "activityType" in frame && frame.activityType === A2UI_ACTIVITY)).toBe(false);
      const previews = frames.flatMap((frame) => readRichUiPreview(frame) ?? []);
      expect(previews.map(({ status }) => status)).toEqual(["building", "removed"]);
      expect(new Set(previews.map(({ surfaceId }) => surfaceId)).size).toBe(1);
      expect(await types()).toEqual(phase === "after" ? ["TOOL_CALL_RESULT", "ACTIVITY_SNAPSHOT"] : []);
      const stored = await loadThreadEvents(db, scope);
      expect(stored.find(({ type }) => type === "TOOL_CALL_ARGS")?.payload).toMatchObject({ delta: tool === "html_render" ? '{}' : '{"template":"comparison"}' });
      expect(JSON.stringify(stored)).not.toContain(page.html);
      const audit = await listAuditEvents(db, { userId: owner, run: { threadId, runId }, tool });
      expect(audit).toContainEqual(expect.objectContaining({ eventType: "action.decided", decision: "allow" }));
      expect(JSON.stringify(audit)).not.toContain("Display details");
      const [effect] = await db.select({ fingerprint: externalEffects.argsFingerprint }).from(externalEffects)
        .where(and(eq(externalEffects.userId, owner), eq(externalEffects.threadId, threadId), eq(externalEffects.runId, runId), eq(externalEffects.tool, tool)));
      expect(effect?.fingerprint).toBe(argumentsFingerprint(JSON.stringify(args)));

      const rows = await loadMessages(db, scope);
      expect(compareProjection(stored, rows).problems).toEqual([]);
      expect(JSON.stringify(runtimeMessages(rows))).not.toContain("Quartz");
      expect(JSON.stringify(runtimeMessages(rows))).not.toContain("Private page payload");
      if (phase === "before") return;

      const activity = stored.find(({ type }) => type === "ACTIVITY_SNAPSHOT")!;
      const surface = readA2uiActivity(activity.payload as Parameters<typeof readA2uiActivity>[0]);
      expect(surface).toMatchObject({ botName: "Comparison bot", summary: args.summary });
      const header = richUiSurfaceHeader(surface!);
      const result = stored.find(({ type }) => type === "TOOL_CALL_RESULT")!.payload as { content: string };
      expect(UiShowResultSchema.parse(JSON.parse(result.content))).toEqual({ surfaceId: surface!.surfaceId, revision: 1, status: "shown", note: UI_SHOWN_NOTE });
      expect(projectMessages(stored).find(({ id }) => id === surface!.anchorMessageId)?.surfaces).toEqual([surface]);

      const historyPath = `/api/threads/${threadId}/messages`;
      const history = async (suffix = "") => ThreadHistoryResponseSchema.parse(await (
        await app.request(historyPath + suffix, { headers: asUser(owner) })
      ).json());
      expect((await history()).messages.find(({ id }) => id === surface!.anchorMessageId)?.surfaces).toEqual([header]);
      const surfacePath = `/api/threads/${threadId}/surfaces/${surface!.surfaceId}`;
      const loaded = await app.request(surfacePath, { headers: asUser(owner) });
      expect(loaded.status).toBe(200);
      expect(await loaded.json()).toEqual(tool === "html_render" ? { ...surface, html: page.html } : surface);
      if (tool === "html_render") {
        expect(owned[0]?.id).toBe(surface!.surfaceId);
      }
      for (const viewer of [member, other]) {
        for (const path of [historyPath, surfacePath]) {
          const denied = await app.request(path, { headers: asUser(viewer) });
          expect(denied.status).toBe(404);
          expect(await denied.json()).toEqual({ error: "not_found" });
        }
      }
      const exportResponse = await app.request(`/api/threads/${threadId}/export?format=json`, { headers: asUser(owner) });
      expect(await exportResponse.text()).toContain(args.summary);
      const search = await app.request("/api/search?q=Quartz", { headers: asUser(owner) });
      expect(await search.text()).toContain(surface!.anchorMessageId);
      expect((await app.request(`/api/threads/${threadId}/clear-context`, { method: "POST", headers: asUser(owner) })).status).toBe(200);
      expect((await history()).messages.some(({ surfaces }) => surfaces?.length)).toBe(false);
      expect((await history("?scope=earlier")).messages.find(({ id }) => id === surface!.anchorMessageId)?.surfaces).toEqual([header]);
      expect((await app.request(surfacePath, { headers: asUser(owner) })).status).toBe(200);
    } finally {
      barrier.stop();
      await worker.close();
      await scratch.drop();
    }
  },
);

