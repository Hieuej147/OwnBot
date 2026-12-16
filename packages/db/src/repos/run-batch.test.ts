import { expect, test, vi } from "vitest";
import type { DbTransaction } from "../client.ts";
import type { Event } from "../schema.ts";
import { insertEvents } from "./events.ts";
import { logRunEvents } from "./run-batch.ts";

vi.mock("./events.ts", () => ({ insertEvents: vi.fn() }));

test("consecutive checkpoints project their new rows without rereading older events", async () => {
  const scope = { threadId: "thread", userId: "user", runId: "run" };
  let written!: Event;
  const select = vi.fn(() => ({
    from: () => ({ where: () => ({ orderBy: async () => [written] }) }),
  }));
  const tx = { select } as unknown as DbTransaction;
  const project = vi.fn(() => []);
  for (let seq = 1; seq <= 2_000; seq++) {
    const data = { runId: scope.runId, type: "TEXT_MESSAGE_CONTENT", payload: { delta: "a", messageId: "message" } };
    const row: Event = { ...data, id: String(seq), threadId: scope.threadId, seq, createdAt: new Date(0), compactedTextHead: null };
    written = row;
    vi.mocked(insertEvents).mockResolvedValueOnce([row]);
    const batch = { ...scope, events: [data], project, projectSinceSeq: seq - 1 };
    await logRunEvents(tx, batch);
    expect(project.mock.lastCall).toEqual([[row], [row]]);
  }
  expect(select.mock.calls).toHaveLength(0);
});
