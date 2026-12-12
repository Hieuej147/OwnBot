import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { backgroundJobKey, formatSkillMarkdown, MESSAGE_LINKED_EVENT, MemoryChangeThreadEventSchema, type SkillLearningMode } from "@ownbot/contracts";
import {
  appendMessages, botMemories, clearThreadContext, createBot, createBotMemory, createChannel, createDb, createRun, createThread,
  deleteBotMemory, deleteUsersByIds, ensureChannelExecutionThread, finishRun, getThreadForUser, jobOutbox, listBotMemories,
  listMemoryChangeThreadEvents, memoryReviewContexts, stageBotMemoryChange, updateBot, type DatabaseHandle,
  auditEvents, createSkill, dismissSkillQuestion, getSkill, getSkillQuestion, listBotSkills, listSkillQuestions, setSkillLearningMode,
} from "@ownbot/db";
import { seedDevUser } from "@ownbot/db/test-seed";
import type { ProviderShortCall } from "@ownbot/runner/executor/provider-short-call.ts";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { reviewMemory } from "@ownbot/runner/services/memory-review.ts";
import { saveLearnedSkill } from "@ownbot/runner/services/skill-learning.ts";

const past = new Date("2026-01-01T12:00:00.000Z");
const empty = JSON.stringify({ add: [], update: [], forget: [] });
const procedure = { name: "monthly-digest", description: "Prepare the recurring report", whenToUse: "On reporting day",
  steps: ["Summarize confirmed work"], checks: ["Verify the dates"], askFirst: [] };
const lesson = (skill: object) => JSON.stringify({ ...JSON.parse(empty), skill });

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("background memory review", () => {
  let handle: DatabaseHandle;
  let scope: { userId: string; botId: string; threadId: string };

  beforeEach(async () => {
    handle = createDb();
    const userId = crypto.randomUUID();
    await seedDevUser(handle.db, { id: userId, email: `${userId}@example.test` });
    const bot = await createBot(handle.db, { userId, name: "Editor", provider: "claude", modelId: "claude-sonnet-4-6", memoryReviewInterval: 10 });
    const thread = await createThread(handle.db, { userId, botId: bot.id });
    scope = { userId, botId: bot.id, threadId: thread.id };
  });

  afterEach(async () => {
    try { await deleteUsersByIds(handle.db, [scope.userId]); }
    finally { await handle.close(); }
  });

  async function turn(text: string, input: { threadId?: string; at?: Date; remember?: string; initiator?: "routine" } = {}) {
    const { db } = handle;
    const context = { ...scope, threadId: input.threadId ?? scope.threadId };
    const thread = await getThreadForUser(db, context);
    const { id: runId } = await createRun(db, { threadId: context.threadId, status: "running", ...(input.initiator ? { initiator: input.initiator } : {}) });
    const at = input.at ?? past;
    await appendMessages(db, {
      ...context, parentId: thread!.headMessageId, createdAt: at,
      messages: [
        { id: crypto.randomUUID(), role: "user", content: text },
        { id: crypto.randomUUID(), role: "assistant", content: "Understood.", runId },
      ],
      events: (rows) => rows.map(({ id, parentId }) => ({
        type: MESSAGE_LINKED_EVENT, runId, payload: { type: MESSAGE_LINKED_EVENT, messageId: id, parentId },
      })),
    });
    if (input.remember) await stageBotMemoryChange(db, {
      ...context, runId, toolCallId: "remember", request: { action: "add", text: input.remember },
    });
    const result = await finishRun(db, {
      ...context, runId, from: ["running"], to: "completed", finishedAt: at,
      events: [{ runId, type: "RUN_FINISHED", payload: { type: "RUN_FINISHED", runId, threadId: context.threadId } }],
    });
    expect(result.ok).toBe(true);
    return runId;
  }

  async function queued(threadId = scope.threadId) {
    const key = backgroundJobKey({ name: "memory.review", payload: { ...scope, threadId } });
    const [row] = await handle.db.select().from(jobOutbox).where(and(eq(jobOutbox.userId, scope.userId), eq(jobOutbox.key, key), eq(jobOutbox.operation, "enqueue")));
    return row;
  }

  async function runReview(shortCall: ProviderShortCall) {
    const row = await queued();
    if (!row) throw new Error("Expected a memory review job");
    await reviewMemory({ db: handle.db, shortCall }, scope, { userId: row.userId, key: row.key, revision: row.revision });
  }

  async function automatic(text: string) {
    const { userId, botId } = scope;
    const [memory] = await handle.db.insert(botMemories).values({
      userId, botId, text, origin: "automatic", inclusion: "searchable", updatedAt: past,
    }).returning();
    return memory!;
  }

  async function learningMode(mode: SkillLearningMode, work: () => Promise<void>) {
    await setSkillLearningMode(handle.db, mode);
    try { await work(); }
    finally { await setSkillLearningMode(handle.db, "automatic"); }
  }

  test.each(["off", "ask", "automatic"] as const)("applies host skill learning mode %s through the review job", async (mode) => {
    await learningMode(mode, async () => {
      const turnIds = [];
      for (let i = 0; i < 3; i++) turnIds.push(await turn("The recurring report worked after checking dates."));
      await runReview(async ({ system }) => {
        expect(system.includes("optional skill field")).toBe(mode !== "off");
        return lesson({ kind: "create", draft: procedure });
      });
      const { db } = handle;
      const rows = await listSkillQuestions(db, scope);
      if (mode === "off") {
        expect(rows).toEqual([]);
        expect(await listBotSkills(db, scope)).toEqual([]);
        return;
      }
      expect(rows).toMatchObject([{ draft: { source: { threadId: scope.threadId, turnIds } }, status: mode === "ask" ? "pending" : "saved" }]);
      if (mode === "ask") {
        expect(await listBotSkills(db, scope)).toEqual([]);
        const row = await getSkillQuestion(db, { ...scope, id: rows[0]!.id });
        expect(await saveLearnedSkill(db, row!, false)).toBe("saved");
      }
      expect(await listBotSkills(db, scope)).toMatchObject([{ enabled: true, skill: { slug: procedure.name } }]);
      const audit = await db.select().from(auditEvents).where(eq(auditEvents.userId, scope.userId)).orderBy(auditEvents.createdAt);
      expect(audit).toContainEqual(expect.objectContaining({ action: "create_skill", decision: "allow", carriedOut: true }));
    });
  });

  test("two reviews proposing the same draft produce at most one question across the actor's chats", async () => {
    await learningMode("ask", async () => {
      const { db } = handle;
      const other = await createThread(db, { userId: scope.userId, botId: scope.botId });
      for (const threadId of [scope.threadId, other.id]) {
        for (let i = 0; i < 3; i++) await turn("Use the verified report procedure.", { threadId });
      }
      const receipts = await Promise.all([queued(), queued(other.id)]);
      let arrived = 0;
      let release!: () => void;
      const ready = new Promise<void>((resolve) => { release = resolve; });
      const shortCall: ProviderShortCall = async () => {
        if (++arrived === 2) release();
        await ready;
        return lesson({ kind: "create", draft: procedure });
      };
      await Promise.all(receipts.map(async (entry, index) => {
        const threadId = index === 0 ? scope.threadId : other.id;
        await reviewMemory({ db, shortCall }, { ...scope, threadId }, { userId: entry!.userId, key: entry!.key, revision: entry!.revision });
      }));
      const questions = [...await listSkillQuestions(db, scope), ...await listSkillQuestions(db, { ...scope, threadId: other.id })];
      expect(questions).toHaveLength(1);
      const [question] = questions;
      await dismissSkillQuestion(db, { ...scope, id: question!.id, threadId: question!.draft.source.threadId });
      for (let i = 0; i < 3; i++) await turn("Use the verified report procedure again.");
      await runReview(async ({ user }) => {
        expect(user).toContain('"status":"dismissed"');
        return lesson({ kind: "create", draft: procedure });
      });
      expect([...await listSkillQuestions(db, scope), ...await listSkillQuestions(db, { ...scope, threadId: other.id })])
        .toMatchObject([{ id: question!.id, status: "dismissed" }]);
    });
  });

  test.each(["paste", "github"] as const)("only a local enabled revision can be updated (%s)", async (source) => {
    const { db } = handle;
    const created = await createSkill(db, { ...scope, slug: procedure.name, name: procedure.name, description: procedure.description,
      content: formatSkillMarkdown(procedure.name, procedure.description, "Check the original material."), source,
      ...(source === "github" ? { github: { url: "https://github.com/acme/skills", commit: "a".repeat(40), path: "report" } } : {}),
    });
    if (created.status !== "saved") throw new Error(created.status);
    for (let i = 0; i < 3; i++) await turn("The report works after verifying its dates first.");
    await runReview(async () => lesson({ kind: "update", skillId: created.id, draft: procedure }));
    const updated = await getSkill(db, { userId: scope.userId, skillId: created.id });
    expect(updated?.latestRevisionNumber).toBe(source === "paste" ? 2 : 1);
    expect(await listSkillQuestions(db, scope)).toHaveLength(source === "paste" ? 1 : 0);
  });

  test("applies add, edit and forget through the shared memory rules and records the review event", async () => {
    const edited = await automatic("Prefers dark themes");
    const forgotten = await automatic("Uses the old template");
    const secret = await automatic("Keep password=fake-secret");
    const manual = await createBotMemory(handle.db, { ...scope, text: "User-controlled fact" });
    if (manual.status !== "saved") throw new Error("Expected a manual memory");
    await turn("Use the light theme.");
    await turn("Forget the old template.");
    const runId = await turn("I always want plain text.");
    const shortCall = vi.fn<ProviderShortCall>(async ({ user, verify }) => {
      await verify?.();
      expect(user).toContain("Person: Use the light theme.");
      expect(user).toContain("Bot: Understood.");
      expect(user).not.toContain("fake-secret");
      return JSON.stringify({
        add: [{ text: "Prefers plain text" }, { text: "PREFERS PLAIN TEXT" }],
        update: [{ memoryId: edited.id, text: "Prefers light themes" }, { memoryId: manual.memory.id, text: "Changed by model" }],
        forget: [forgotten.id, secret.id],
      });
    });
    await runReview(shortCall);
    expect(shortCall).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ modelId: "claude-haiku-5-5" }));
    const rows = await listBotMemories(handle.db, scope);
    expect(rows.map(({ text }) => text).sort()).toEqual(["Keep password=fake-secret", "Prefers light themes", "Prefers plain text", "User-controlled fact"]);
    expect(rows.find(({ text }) => text === "Prefers plain text")).toMatchObject({ origin: "review", sourceThreadId: scope.threadId });
    const [event] = await listMemoryChangeThreadEvents(handle.db, scope.userId, scope.threadId);
    const payload = event!.payload as { value: object };
    expect(MemoryChangeThreadEventSchema.parse({ ...payload.value, seq: event!.seq, createdAt: event!.createdAt.toISOString() }))
      .toMatchObject({ origin: "review", runId, changes: [
        { action: "forgotten", memoryId: forgotten.id }, { action: "updated", memoryId: edited.id }, { action: "added", text: "Prefers plain text" },
      ] });
    expect(await queued()).toBeUndefined();
  });

  test("leaves a memory changed after the snapshot even when both writes share a millisecond", async () => {
    const changed = await automatic("Old fact");
    const unaffected = await automatic("Other fact");
    for (let i = 0; i < 3; i++) await turn(`Turn ${i}`);
    await runReview(async () => {
      await handle.db.update(botMemories).set({ text: "Changed during review", updatedAt: sql`${botMemories.updatedAt} + interval '1 microsecond'` })
        .where(and(eq(botMemories.userId, scope.userId), eq(botMemories.id, changed.id)));
      return JSON.stringify({ add: [], update: [{ memoryId: changed.id, text: "Stale edit" }], forget: [unaffected.id] });
    });
    expect((await listBotMemories(handle.db, scope)).map(({ text }) => text)).toEqual(["Changed during review"]);
  });

  test("a turn finishing during the call stays pending for the next review", async () => {
    for (let i = 0; i < 3; i++) await turn(`First batch ${i}`);
    await runReview(async () => {
      await turn("Turn during the provider call");
      return JSON.stringify({ add: [{ text: "First batch fact" }], update: [], forget: [] });
    });
    expect((await listBotMemories(handle.db, scope)).map(({ text }) => text)).toEqual(["First batch fact"]);
    expect(await queued()).toBeUndefined();
    await turn("Next batch 2");
    await turn("Next batch 3");
    const shortCall = vi.fn<ProviderShortCall>(async () => empty);
    await runReview(shortCall);
    const prompt = shortCall.mock.calls[0]?.[0].user;
    expect(prompt).toContain("Turn during the provider call");
    expect(prompt).not.toContain("Person: First batch");
  });

  test("drops the full draft if the person empties memory while the review runs", async () => {
    const memory = await automatic("Stored fact");
    for (let i = 0; i < 3; i++) await turn(`Turn ${i}`);
    await runReview(async () => {
      expect(await deleteBotMemory(handle.db, { ...scope, memoryId: memory.id })).toBe(true);
      await automatic("Replacement fact");
      return JSON.stringify({ add: [{ text: "Stale addition" }], update: [], forget: [] });
    });
    expect((await listBotMemories(handle.db, scope)).map(({ text }) => text)).toEqual(["Replacement fact"]);
    expect(await listMemoryChangeThreadEvents(handle.db, scope.userId, scope.threadId)).toEqual([]);
  });

  test.each(["invalid_answer", "provider"] as const)("drops a failed review and records only the %s reason", async (reason) => {
    for (let i = 0; i < 3; i++) await turn(`Turn ${i}`);
    const logs = captureLogs();
    try {
      await runReview(async () => {
        if (reason === "provider") throw new Error("Quota diagnostic with private text");
        return "Malformed answer with private text";
      });
      expect(logs.events).toContainEqual({ event: "memory.review_failed", threadId: scope.threadId, reason });
      expect(logs.output()).not.toContain("private text");
    } finally { logs.restore(); }
    expect(await listBotMemories(handle.db, scope)).toEqual([]);
    expect(await listMemoryChangeThreadEvents(handle.db, scope.userId, scope.threadId)).toEqual([]);
    expect(await queued()).toBeUndefined();
  });

  test("Off skips pending reviews and schedules neither turns nor clears", async () => {
    for (let i = 0; i < 3; i++) await turn(`Turn ${i}`);
    await updateBot(handle.db, { ...scope, fields: { memoryReviewInterval: 0 } });
    const call = vi.fn<ProviderShortCall>(async () => empty);
    await runReview(call);
    expect(call).not.toHaveBeenCalled();
    for (let i = 0; i < 10; i++) await turn(`Off turn ${i}`);
    expect(await queued()).toBeUndefined();
    expect(await clearThreadContext(handle.db, scope)).toMatchObject({ status: "cleared" });
    expect(await queued()).toBeUndefined();
  });

  test("group turns never increment the counter or schedule a review", async () => {
    const channel = await createChannel(handle.db, { userId: scope.userId, name: "Group" });
    const thread = await ensureChannelExecutionThread(handle.db, { ...scope, channelId: channel.id });
    for (let i = 0; i < 3; i++) await turn(`Group turn ${i}`, { threadId: thread!.id });
    expect(await queued(thread!.id)).toBeUndefined();
    expect(await handle.db.select().from(memoryReviewContexts).where(eq(memoryReviewContexts.threadId, thread!.id))).toEqual([]);
  });

  test("routine runs neither increment the counter nor appear in the review transcript", async () => {
    await turn("Private turn 1");
    await turn("Routine-only content", { initiator: "routine" });
    await turn("Private turn 2");
    expect(await queued()).toBeUndefined();
    await turn("Private turn 3");
    const shortCall = vi.fn<ProviderShortCall>(async () => empty);
    await runReview(shortCall);
    expect(shortCall.mock.calls[0]?.[0].user).toContain("Private turn 1");
    expect(shortCall.mock.calls[0]?.[0].user).not.toContain("Routine-only content");
  });

  test("clear context schedules the retiring conversation before the next context", async () => {
    await turn("Retiring conversation");
    expect(await queued()).toBeUndefined();
    expect(await clearThreadContext(handle.db, scope)).toMatchObject({ status: "cleared" });
    const retiring = await queued();
    expect(retiring?.availableAt).toEqual(past);
    await turn("New context");
    const shortCall = vi.fn<ProviderShortCall>(async () => empty);
    await runReview(shortCall);
    expect(shortCall.mock.calls[0]?.[0].user).toContain("Retiring conversation");
    expect(shortCall.mock.calls[0]?.[0].user).not.toContain("New context");
    expect(await queued()).toBeUndefined();
  });

  test("idle work is delayed from the newest turn and the tenth turn makes it immediately due", async () => {
    for (let i = 0; i < 2; i++) await turn(`Turn ${i}`);
    expect(await queued()).toBeUndefined();
    await turn("Third");
    expect((await queued())?.availableAt).toEqual(new Date(past.getTime() + 15 * 60_000));
    const later = new Date(past.getTime() + 60_000);
    for (let i = 4; i < 10; i++) await turn(`Turn ${i}`, { at: later });
    expect((await queued())?.availableAt).toEqual(new Date(later.getTime() + 15 * 60_000));
    await turn("Tenth", { at: later });
    expect((await queued())?.availableAt).toEqual(later);
    await turn("Remember explicitly", { remember: "A fact the turn kept" });
    expect(await queued()).toBeUndefined();
    await turn("First after remembering");
    await turn("Second after remembering");
    expect(await queued()).toBeUndefined();
    await turn("Third after remembering");
    const shortCall = vi.fn<ProviderShortCall>(async () => empty);
    await runReview(shortCall);
    expect(shortCall.mock.calls[0]?.[0].user).toContain("First after remembering");
    expect(shortCall.mock.calls[0]?.[0].user).not.toContain("Person: Remember explicitly");
  });
});
