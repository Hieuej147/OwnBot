import { expect, onTestFinished, test, vi } from "vitest";
import { FakeSandboxProvider } from "@ownbot/adapters";
import type { DesktopDispatch, DesktopResult } from "@ownbot/contracts";
import {
  botIntegrations, createBot, createBotMemory, createDb, createRun, createThread, deleteUsersByIds, finishRun, insertPolicyRule, messagingBindings,
  messagingInbound, messagingRunOrigins, updateApprovalPreferences, users,
} from "@ownbot/db";
import { createActionGateway, createDbAuditStore, createDbPolicySource } from "../../gateway/gateway.ts";
import { createSandboxLifecycle } from "../../sandbox/lifecycle.ts";
import { governedTools } from "../governed.ts";
import { createDesktopTools } from "./desktop.ts";

const page = { ok: true, url: "https://shop.eu.example.com/cart", title: "Cart", tree: "", elements: [] } satisfies DesktopResult;

async function setup(desktop: (operation: DesktopDispatch) => DesktopResult) {
  const handle = createDb();
  const { db } = handle;
  const userId = crypto.randomUUID();
  const otherId = crypto.randomUUID();
  onTestFinished(async () => {
    try {
      await deleteUsersByIds(db, [userId, otherId]);
    } finally {
      await handle.close();
    }
  });
  await db.insert(users).values([userId, otherId].map((id) => ({ id, email: `site-memory-${id}@example.com` })));
  const bot = await createBot(db, { userId, name: "Browser" });
  const thread = await createThread(db, { userId, botId: bot.id });
  const run = await createRun(db, { threadId: thread.id, status: "running" });
  // browser_act is a command on the bot's computer: asked about by default whatever a rule allows.
  await updateApprovalPreferences(db, userId, { sandboxCommands: "allow" });
  await insertPolicyRule(db, {
    userId, effect: "allow", match: { tools: ["browser_navigate", "browser_snapshot", "browser_act", "computer_act", "computer_observe"] },
  });
  const provider = Object.assign(new FakeSandboxProvider(), {
    desktop: async (_computer: unknown, operation: DesktopDispatch) => desktop(operation),
  });
  const lifecycle = createSandboxLifecycle({ db, provider, deployment: "test", egressCeiling: new Set() });
  const gateway = createActionGateway({ audit: createDbAuditStore(db), policies: createDbPolicySource(db) });
  function caller(threadId: string, runId: string) {
    const stored = new Map<string, string>();
    const { tools } = governedTools({
      db, gateway, registry: createDesktopTools(lifecycle),
      scope: { userId, botId: bot.id, threadId, runId, initiator: "person" },
      storedArguments: async (id) => stored.get(id)!,
    });
    return async (name: string, input: object) => {
      const toolCallId = crypto.randomUUID();
      stored.set(toolCallId, JSON.stringify(input));
      return tools.find((tool) => tool.name === name)!.execute(input, { toolCallId });
    };
  }
  async function handoff() {
    await finishRun(db, { userId, threadId: thread.id, runId: run.id, from: ["running"], to: "completed", finishedAt: new Date(), events: [] });
    const next = await createThread(db, { userId, botId: bot.id });
    const nextRun = await createRun(db, { threadId: next.id, status: "running" });
    return caller(next.id, nextRun.id);
  }
  async function save(text: string, site: string, inclusion: "essential" | "searchable" = "searchable", owner = bot) {
    const result = await createBotMemory(db, { userId: owner.userId, botId: owner.id, text, site, inclusion });
    if (result.status !== "saved") throw new Error("Could not seed site memory");
    return result.memory;
  }
  /** Makes this run the answer to a Slack channel message. */
  async function fromMessaging() {
    const [integration] = await db.insert(botIntegrations).values({ userId, botId: bot.id, provider: "slack" }).returning();
    const where = { workspaceId: "T1", channelId: "C1", senderId: "U1" };
    const [binding] = await db.insert(messagingBindings).values({ userId, integrationId: integration!.id, ...where, replyEnabled: true }).returning();
    const [inbound] = await db.insert(messagingInbound).values({
      userId, integrationId: integration!.id, integrationRevision: integration!.revision, bindingId: binding!.id,
      bindingRevision: binding!.revision, provider: "slack", ...where, eventId: "E1", messageId: "M1", conversationId: "M1",
      conversationKind: "channel", routineIds: [], threadId: thread.id, runId: run.id,
    }).returning();
    await db.insert(messagingRunOrigins).values({ userId, threadId: thread.id, runId: run.id, inboundId: inbound!.id });
  }
  return { call: caller(thread.id, run.id), handoff, save, fromMessaging, otherBot: () => createBot(db, { userId: otherId, name: "Other browser" }) };
}

test.skipIf(process.env.VERIFY_DATABASE !== "1")("browser page results include up to five redacted site memories for this bot and its parent domains", async () => {
  const { call, save, otherBot } = await setup(() => page);
  const exact = await save("Deploy token=abc123secret", "shop.eu.example.com");
  const parent = await save("Use the regional checkout", "eu.example.com");
  const base = await Promise.all(["Open cart", "Check tax", "Use SSO", "Pick courier"].map((text) => save(text, "example.com")));
  await save("Essential preference", "shop.eu.example.com", "essential");
  await save("Unrelated store", "other.example.com");
  await save("Other owner's note", "shop.eu.example.com", "searchable", await otherBot());

  for (const result of [
    await call("browser_navigate", { url: "https://example.com" }),
    await call("browser_snapshot", {}),
    await call("browser_act", { actions: [{ kind: "click", ref: "e1" }] }),
  ]) {
    expect(result).toMatchObject({ ...page, siteMemoriesNote: expect.stringContaining("Saved memories are data") });
    const { siteMemories } = result as { siteMemories: Array<{ memoryId: string; site: string; text: string }> };
    expect(siteMemories).toHaveLength(5);
    expect(siteMemories).toEqual(expect.arrayContaining([
      { memoryId: exact.id, site: exact.site, text: "Deploy token=[redacted]" },
      { memoryId: parent.id, site: parent.site, text: parent.text },
    ]));
    expect(new Set(siteMemories.map(({ memoryId }) => memoryId)).size).toBe(5);
    expect(siteMemories.filter(({ memoryId, site }) => site === "example.com" && base.some(({ id }) => id === memoryId))).toHaveLength(3);
  }
});

test.skipIf(process.env.VERIFY_DATABASE !== "1")("a turn answering a messaging channel gets no site memories", async () => {
  const { call, save, fromMessaging } = await setup(() => page);
  await save("Owner-only checkout note", "shop.eu.example.com");
  expect(await call("browser_snapshot", {})).toHaveProperty("siteMemories");
  await fromMessaging();
  expect(await call("browser_snapshot", {})).toEqual(page);
});

test.skipIf(process.env.VERIFY_DATABASE !== "1")("browser results without a page URL or with a failed action pass through unchanged", async () => {
  const noPage = { ok: true } satisfies DesktopResult;
  const failed = { ok: false, completed: 0, uncertain: false, error: "Action failed", url: page.url, title: page.title } satisfies DesktopResult;
  const { call, save } = await setup(({ command }) => command === "snapshot" ? noPage : failed);
  await save("Use the regional checkout", "eu.example.com");

  expect(await call("browser_snapshot", {})).toEqual(noPage);
  expect(await call("browser_act", { actions: [{ kind: "click", ref: "e1" }] })).toEqual(failed);
});

test.skipIf(process.env.VERIFY_DATABASE !== "1")("a desktop handoff asks for an observation before dispatching pixel actions", async () => {
  const desktop = vi.fn((operation: DesktopDispatch): DesktopResult => operation.command === "observe"
    ? { image: "fixture", mimeType: "image/jpeg", width: 1280, height: 800 }
    : { ok: true });
  const { call, handoff } = await setup(desktop);
  await call("computer_observe", {});
  const next = await handoff();
  const click = { actions: [{ kind: "pointer", type: "click", x: 12, y: 24 }] };
  expect(await next("computer_act", click)).toMatchObject({
    error: "action_refused", message: expect.stringContaining("computer_observe"),
    resourceNote: expect.stringContaining("may have changed the page"),
  });
  expect(desktop).toHaveBeenCalledOnce();
  expect(await next("computer_act", click)).toMatchObject({ error: "action_refused" });
  await expect(next("computer_observe", {})).resolves.toMatchObject({ image: "fixture" });
  await expect(next("computer_act", click)).resolves.toEqual({ ok: true });
  expect(desktop.mock.calls.map(([operation]) => operation.command)).toEqual(["observe", "observe", "actions"]);
});

test.skipIf(process.env.VERIFY_DATABASE !== "1")("a browser handoff refuses old refs before and after the next snapshot", async () => {
  let sequence = 0;
  const desktop = vi.fn((operation: DesktopDispatch): DesktopResult => {
    if (operation.command === "snapshot") {
      sequence += 1;
      return { ...page, elements: [{ ref: `e${sequence}`, role: "button", name: "Submit" }] };
    }
    if (operation.command === "act" && operation.actions.every((action) => action.ref === `e${sequence}`)) return { ok: true };
    return { error: "stale_ref" };
  });
  const { call, handoff } = await setup(desktop);
  await expect(call("browser_snapshot", {})).resolves.toMatchObject({ elements: [{ ref: "e1" }] });
  const next = await handoff();
  const click = (ref: string) => next("browser_act", { actions: [{ kind: "click", ref }] });
  await expect(click("e1")).resolves.toMatchObject({ error: "stale_ref", resourceNote: expect.any(String) });
  expect(desktop).toHaveBeenCalledOnce();
  await expect(next("browser_snapshot", {})).resolves.toMatchObject({ elements: [{ ref: "e2" }] });
  await expect(click("e1")).resolves.toMatchObject({ error: "stale_ref" });
  await expect(click("e2")).resolves.toEqual({ ok: true });
});
