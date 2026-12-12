import { expect, test } from "vitest";
import { type BotWaitRow, wokenWaitsText } from "./bot-waits.ts";

test("wake context contains the saved request, note and identity of every selected wait", () => {
  const createdAt = new Date("2030-03-02T08:00:00Z");
  const threadId = crypto.randomUUID();
  const wait: BotWaitRow = {
    id: crypto.randomUUID(), userId: crypto.randomUUID(), botId: crypto.randomUUID(), scheduleId: null,
    requestThreadId: threadId, requestText: "Send the reconciled invoice.", note: "Wait for confirmation from Accounting.",
    createdAt, wokenAt: new Date("2030-03-02T12:00:00Z"), wakeThreadId: threadId, wakeRunId: crypto.randomUUID(),
  };
  const next = { ...wait, id: crypto.randomUUID(), requestText: "Confirm the dispatch time.", note: "Check the manifest." };
  const text = wokenWaitsText([wait, next]);
  for (const row of [wait, next]) {
    expect(text).toContain(row.id);
    expect(text).toContain(row.note);
    expect(text).toContain(row.requestText);
  }
  expect(text).toContain("close_wait");
  expect(text.indexOf(wait.id)).toBeLessThan(text.indexOf(next.id));
});
