import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { FakeSandboxProvider } from "@ownbot/adapters";
import { auditEvents, createBot, createDb, deleteUsersByIds, insertPolicyRule, loadThreadEvents } from "@ownbot/db";
import { createApp } from "@ownbot/server";
import { createSandboxLifecycle } from "@ownbot/runner/sandbox/lifecycle.ts";
import { createAppAuth } from "../../../apps/server/src/auth/app-auth.ts";
import { parseAuthSettings } from "../../../apps/server/src/auth/settings.ts";
import { asUser, postRun, runBody, seedActor, signInAs, sseEvents } from "./harness.ts";
import { openMcpRelay } from "../../../apps/agent-computer/src/mcp-relay.ts";
import { fakeProviderCli, localAgentStdio } from "./provider-fakes.ts";
import { TEST_AUTH_ENV } from "./test-auth-env.ts";

const enabled = process.env.VERIFY_DATABASE === "1";
/** The fake CLI each provider's adapter talks to (its protocol family). */
const FAKES = { claude: "claude", codex: "codex", opencode: "acp", pi: "pi", muse: "muse" } as const;
/** A model each fake offers: the ACP fake lists its models, so it refuses one it does not offer. */
const MODELS = { claude: "fake-model", codex: "fake-model", opencode: "large", pi: "fake-model", muse: "fake-model" } as const;

test.skipIf(!enabled).each([
  ["claude", true, false], ["codex", true, false], ["codex", false, false],
  ["opencode", true, false], ["pi", true, false], ["muse", true, false],
  ["claude", true, true], ["codex", true, true],
] as const)("a %s bot runs in its agent computer and audits the Bash decision (approved: %s, bot grant: %s)", async (providerId, approved, botGrant) => {
  const handle = createDb();
  const db = handle.db;
  const userId = await seedActor(db);
  const other = await seedActor(db);
  await signInAs(db, userId, "admin");
  await signInAs(db, other, "admin");
  const auth = createAppAuth(db, parseAuthSettings({ ...TEST_AUTH_ENV, INITIAL_ADMIN_EMAILS: `actor-${userId}@example.com` }, () => {}));
  const log = join(mkdtempSync(join(tmpdir(), "ownbot-claude-cli-")), "log.jsonl");
  const provider = new FakeSandboxProvider();
  provider.agentStdio = localAgentStdio(fakeProviderCli(FAKES[providerId]), log, openMcpRelay);
  const sandbox = createSandboxLifecycle({ db, provider, deployment: "test", egressCeiling: new Set() });
  const app = createApp({ db, auth, durable: false, sandbox });
  const bot = await createBot(db, { userId, name: "Claude", runtimeKind: "cli", provider: providerId, modelId: MODELS[providerId] });
  const otherBot = await createBot(db, { userId: other, name: "Not mine", runtimeKind: "cli", provider: providerId });

  const message = (text: string) => ({ id: crypto.randomUUID(), role: "user" as const, content: text });

  try {
    if (botGrant) {
      const grant = await app.request(`/api/bots/${bot.id}/policy-rules`, {
        method: "POST", body: JSON.stringify({ tool: "run_command" }), headers: { ...asUser(userId), "content-type": "application/json" },
      });
      expect(grant.status).toBe(201);
    } else {
      await insertPolicyRule(db, { userId, effect: "ask", match: { tools: ["run_command"] }, label: "Ask for Bash" });
    }
    const threadId = crypto.randomUUID();
    const response = await postRun(app, { userId, botId: bot.id, body: runBody({ threadId, messages: [message("hello")] }) });
    const frames: Array<Record<string, unknown>> = [];
    for await (const frame of sseEvents(response)) {
      frames.push(frame as unknown as Record<string, unknown>);
      const event = frame as unknown as { name?: string; value?: { interruptId?: string; tool?: string } };
      if (event.name !== "ownbot.cli.approval" || !event.value?.interruptId) continue;
      // The grant covers shell commands only. Codex also asks before it edits a file.
      if (botGrant) expect(event.value.tool).not.toBe("run_command");
      const answered = await app.request(`/api/approvals/inbox/${event.value.interruptId}/answer`, {
        method: "POST", body: JSON.stringify({ approved }), headers: { ...asUser(userId), "content-type": "application/json" },
      });
      expect(answered.status).toBe(202);
    }
    expect(frames.at(-1), JSON.stringify(frames.at(-1))).toMatchObject({ type: "RUN_FINISHED" });
    const text = frames.flatMap((frame) => frame.type === "TEXT_MESSAGE_CONTENT" ? [String(frame.delta)] : []).join("");
    expect(text).toContain(approved ? "Ran it." : "Skipped it.");

    if (providerId === "codex") {
      const tool = frames.find((frame) => frame.type === "TOOL_CALL_START" && frame.toolCallName === "run_command")!;
      const result = frames.filter((frame) => frame.type === "TOOL_CALL_RESULT" && frame.toolCallId === tool.toolCallId);
      expect(result).toEqual([expect.objectContaining(approved ? { content: "ok" } : { metadata: { ownbot: { error: "refused" } } })]);
      const eventLog = await loadThreadEvents(db, { userId, threadId });
      const stored = eventLog.filter(({ type, payload }) => type === "TOOL_CALL_RESULT" && (payload as { toolCallId?: string }).toolCallId === tool.toolCallId);
      expect(stored.map(({ payload }) => payload)).toEqual([expect.objectContaining({
        type: "TOOL_CALL_RESULT", messageId: result[0]!.messageId, content: result[0]!.content,
      })]);
      const tail = eventLog.find(({ type, payload }) => type === "TEXT_MESSAGE_CONTENT" && (payload as { delta?: string }).delta?.includes(approved ? "Ran " : "Skipped "))!;
      const tailId = (tail.payload as { messageId: string }).messageId;
      const previousResult = eventLog.filter(({ seq, type }) => seq < tail.seq && type === "TOOL_CALL_RESULT").at(-1)!;
      expect(eventLog.map(({ payload }) => payload)).toContainEqual(expect.objectContaining({
        type: "ownbot.message.linked", messageId: tailId, parentId: (previousResult.payload as { messageId: string }).messageId,
      }));
    }

    // The CLI ran in an agent computer of this provider, started by its adapter.
    expect(provider.calls.find((call) => call.method === "provision")?.detail).toMatchObject({ profile: "agent", agentProvider: providerId });
    const lines = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    // The decision reaches the CLI and the OwnBot tool answers without error.
    const answered = JSON.stringify(lines);
    expect(answered).toMatch({ claude: /"permission":"allow"/, codex: approved ? /"command":"accept"/ : /"command":"decline"/, opencode: /"optionId":"yes"/, pi: /"confirmed":true/, muse: /"choice":"yes"/ }[providerId]);
    expect(answered).toMatch(providerId === "codex" ? /"success":true/ : /"isError":false/);

    const audit = await db.select({ action: auditEvents.action, eventType: auditEvents.eventType, decision: auditEvents.decision })
      .from(auditEvents).where(and(eq(auditEvents.userId, userId), eq(auditEvents.threadId, threadId)));
    expect(audit).toEqual(expect.arrayContaining([
      { action: "provider_session", eventType: "action.decided", decision: "allow" },
      { action: "run_command", eventType: "action.decided", decision: botGrant ? "allow" : "ask" },
      ...(botGrant ? [] : [{ action: "run_command", eventType: approved ? "action.approved" : "action.rejected", decision: approved ? "allow" : "deny" }]),
      { action: "get_current_time", eventType: "action.decided", decision: "allow" },
    ]));

    // A finished turn keeps the computer for the next one; only a Stop or a failure removes it.
    expect(provider.isRunning(bot.id, 1)).toBe(true);
    expect(provider.calls.some((call) => call.method === "stop")).toBe(false);

    // Another person's CLI bot never starts a process on the host owner's sign-in.
    const before = provider.calls.length;
    const refused = await postRun(app, { userId: other, botId: otherBot.id, body: runBody({ threadId: crypto.randomUUID(), messages: [message("hi")] }) });
    const refusedFrames = [];
    for await (const frame of sseEvents(refused)) refusedFrames.push(frame);
    expect(refusedFrames.at(-1)?.type).toBe("RUN_ERROR");
    expect(provider.calls.slice(before)).toEqual([]);
  } finally {
    await deleteUsersByIds(db, [userId, other]);
    await handle.close();
  }
});
