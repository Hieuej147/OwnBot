import { describe, expect, test } from "vitest";
import { BackgroundJobSchema, QueuedJobSchema, backgroundJobKey, type BackgroundJob } from "./background-jobs.ts";

describe("background job security boundary", () => {
  const userId = crypto.randomUUID();
  const job: BackgroundJob = { name: "run.continue", payload: { userId, threadId: crypto.randomUUID(), runId: crypto.randomUUID() } };

  test("identical client run ids belonging to different users have different queue keys", () => {
    expect(backgroundJobKey(job)).not.toBe(backgroundJobKey({ ...job, payload: { ...job.payload, userId: crypto.randomUUID() } }));
  });

  test("identical client run ids in two threads of one user have different queue keys", () => {
    expect(backgroundJobKey(job)).not.toBe(backgroundJobKey({ ...job, payload: { ...job.payload, threadId: crypto.randomUUID() } }));
  });

  test("rejects a receipt forged for another user or entity", () => {
    const receipt = { userId, key: backgroundJobKey(job), revision: 1 };
    expect(QueuedJobSchema.safeParse({ job, receipt }).success).toBe(true);
    expect(QueuedJobSchema.safeParse({ job, receipt: { ...receipt, userId: crypto.randomUUID() } }).success).toBe(false);
    expect(QueuedJobSchema.safeParse({ job, receipt: { ...receipt, key: `${userId}:run.continue:${crypto.randomUUID()}` } }).success).toBe(false);
  });

  test("semantic sync keys distinguish each memory and bot-wide cleanup", () => {
    const botId = crypto.randomUUID();
    const memoryId = crypto.randomUUID();
    const sync = (payload: { userId: string; botId: string; memoryId?: string }) => backgroundJobKey({ name: "memory.sync", payload });
    const key = sync({ userId, botId, memoryId });
    expect(sync({ userId, botId })).not.toBe(key);
    expect(sync({ userId, botId: crypto.randomUUID(), memoryId })).not.toBe(key);
    expect(sync({ userId: crypto.randomUUID(), botId, memoryId })).not.toBe(key);
  });

  test("rejects unknown jobs, extra actor fields, malformed ids and invalid occurrence times", () => {
    expect(BackgroundJobSchema.safeParse({ name: "shell.run", payload: job.payload }).success).toBe(false);
    expect(BackgroundJobSchema.safeParse({ ...job, payload: { ...job.payload, owner: userId } }).success).toBe(false);
    expect(BackgroundJobSchema.safeParse({ ...job, payload: { ...job.payload, runId: "invalid" } }).success).toBe(false);
    expect(BackgroundJobSchema.safeParse({ name: "routine.wakeup", payload: { userId, routineId: crypto.randomUUID(), scheduledFor: "tomorrow" } }).success).toBe(false);
    expect(QueuedJobSchema.safeParse({ job, receipt: { userId, key: backgroundJobKey(job), revision: 0 } }).success).toBe(false);
  });
});
