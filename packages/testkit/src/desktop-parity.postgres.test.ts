import { FakeSandboxProvider } from "@ownbot/adapters";
import { createBot, createDb, createRun, createThread, deleteUsersByIds, listAuditEvents, users } from "@ownbot/db";
import { createActionGateway, createDbAuditStore, createDbPolicySource } from "@ownbot/runner/gateway/gateway.ts";
import { ApprovalPending, governedTools } from "@ownbot/runner/tools/governed.ts";
import { expect, onTestFinished, test, vi } from "vitest";
import { createSandboxLifecycle } from "../../runner/src/sandbox/lifecycle.ts";
import { createDesktopTools } from "../../runner/src/tools/builtin/desktop.ts";

test.skipIf(process.env.VERIFY_DATABASE !== "1")("browser transfers and app opens reach the approval gate before the provider", async () => {
  const handle = createDb();
  const { db } = handle;
  const userId = crypto.randomUUID();
  onTestFinished(async () => {
    try { await deleteUsersByIds(db, [userId]); } finally { await handle.close(); }
  });
  await db.insert(users).values({ id: userId, email: `${userId}@desktop.test` });
  const bot = await createBot(db, { userId, name: "Desktop parity" });
  const thread = await createThread(db, { userId, botId: bot.id });
  const run = await createRun(db, { threadId: thread.id, status: "running" });
  const desktop = vi.fn(async () => ({ ok: true as const }));
  const provider = Object.assign(new FakeSandboxProvider(), { desktop });
  const lifecycle = createSandboxLifecycle({ db, provider, deployment: "test", egressCeiling: new Set() });
  const gateway = createActionGateway({ mode: "always_allow", audit: createDbAuditStore(db), policies: createDbPolicySource(db) });
  const args = new Map<string, string>();
  const { tools } = governedTools({
    db, gateway, registry: createDesktopTools(lifecycle),
    scope: { userId, botId: bot.id, threadId: thread.id, runId: run.id, initiator: "person" },
    storedArguments: async (callId) => args.get(callId)!,
  });
  const call = (name: string, input: object) => {
    const toolCallId = crypto.randomUUID();
    args.set(toolCallId, JSON.stringify(input));
    return tools.find((tool) => tool.name === name)!.execute(input, { toolCallId });
  };
  await expect(call("browser_navigate", { url: "https://example.com/report.pdf" })).resolves.toBeInstanceOf(ApprovalPending);
  await expect(call("browser_act", { actions: [{ kind: "upload", ref: "e1", paths: ["fixture.txt"] }] })).resolves.toBeInstanceOf(ApprovalPending);
  await expect(call("computer_act", { actions: [{ kind: "open_app", app: "browser" }] })).resolves.toBeInstanceOf(ApprovalPending);
  await expect(call("computer_act", { actions: [{ kind: "open_app", app: "terminal" }] })).rejects.toMatchObject({ code: "invalid_arguments" });
  expect(desktop).not.toHaveBeenCalled();
  const audit = await listAuditEvents(db, { userId, run: { threadId: thread.id, runId: run.id }, decisionsOnly: true });
  for (const action of ["browser_navigate", "browser_act", "computer_act"]) {
    expect(audit).toContainEqual(expect.objectContaining({ action, decision: "ask", carriedOut: false }));
  }
});
