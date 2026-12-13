import { expect, test, vi } from "vitest";
import { answerPath, createAnswerQueue, decision, isExpired } from "./answers";

const first = { id: "first", reason: "tool_call" };
const last = { id: "last", reason: "tool_call" };

test("answers a live inbox item directly and resumes paused AG-UI interrupts", () => {
  expect(answerPath({ live: true }, first)).toBe("inbox");
  expect(answerPath({}, first)).toBe("resume");
  expect(answerPath(undefined, first)).toBe("resume");
  expect(answerPath({}, undefined)).toBeUndefined();
  expect(decision(true, true, true)).toEqual({ doneByPerson: true });
  expect(decision(true, true, false)).toEqual({ approved: true });
  expect(decision(false, false, true)).toEqual({ approved: false });
});

test("rejects expired and malformed expiry values and ignores already sent answers", async () => {
  const now = () => new Date("2026-01-01T00:00:00Z").getTime();
  const expiresAt = "2026-01-01T00:00:00Z";
  expect(isExpired({ expiresAt }, now())).toBe(true);
  expect(isExpired({ expiresAt: "invalid" }, now())).toBe(true);
  expect(isExpired({}, now())).toBe(false);
  const queue = createAnswerQueue();
  let finish!: () => void;
  const submit = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
  const args = { id: first.id, body: { approved: true }, submit, update: () => {}, now };
  await expect(queue.answer({ ...args, expiresAt })).rejects.toThrow("expired");
  expect(submit).not.toHaveBeenCalled();
  const sent = queue.answer({ ...args, expiresAt: undefined });
  await queue.answer({ ...args, expiresAt: undefined });
  expect(submit).toHaveBeenCalledOnce();
  finish();
  await sent;
  expect(queue.answered(first.id)).toBe(true);
  await queue.answer({ ...args, expiresAt: undefined });
  expect(submit).toHaveBeenCalledOnce();
});

test("holds earlier choices and sends a paused batch together once", async () => {
  const queue = createAnswerQueue();
  const submit = vi.fn(async () => {}).mockRejectedValueOnce(new Error("Network error"));
  const args = { open: [first, last], expiresAt: undefined, submit, update: () => {} };
  await queue.answer({ ...args, id: first.id, body: { approved: true } });
  expect(queue.waiting(first.id)).toBe(true);
  expect(submit).not.toHaveBeenCalled();
  await expect(queue.answer({ ...args, id: last.id, body: { approved: false } })).rejects.toThrow("Network error");
  expect(queue.waiting(first.id)).toBe(true);
  expect(queue.waiting(last.id)).toBe(false);
  await queue.answer({ ...args, id: last.id, body: { approved: false } });
  expect(submit).toHaveBeenLastCalledWith([
    { interruptId: first.id, status: "resolved", payload: { approved: true } },
    { interruptId: last.id, status: "resolved", payload: { approved: false } },
  ]);
  expect(queue.answered(last.id)).toBe(true);
});
