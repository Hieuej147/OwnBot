import { expect, test } from "vitest";
import { ChangeEventSchema } from "./changes.ts";

test("change events retain existing topics and accept a thread identifier only", () => {
  const id = crypto.randomUUID();
  for (const change of [{ topic: "bots" }, { topic: "channel", id }, { topic: "computer-activity", id }, { topic: "thread", id }]) {
    expect(ChangeEventSchema.parse(change)).toEqual(change);
  }
  for (const change of [{ topic: "thread" }, { topic: "thread", id: "invalid" }, { topic: "thread", id, text: "Private message" }]) {
    expect(ChangeEventSchema.safeParse(change).success).toBe(false);
  }
});

test("read changes carry only the new read position", () => {
  const id = crypto.randomUUID();
  const thread = { topic: "thread-read", id, position: { seq: 4, manualUnreadSeq: 0, unread: false } };
  const channel = { topic: "channel-read", id, position: { seq: 4, readSeq: 4, unread: false } };
  for (const change of [thread, channel]) expect(ChangeEventSchema.parse(change)).toEqual(change);
  for (const change of [{ topic: "thread-read", id }, { ...thread, text: "Private message" }, { ...channel, position: { ...channel.position, text: "Private" } }]) {
    expect(ChangeEventSchema.safeParse(change).success).toBe(false);
  }
});

test("invitation, vault request and user computer changes carry no fields", () => {
  for (const topic of ["invitations", "vault-requests", "user-computers"] as const) {
    expect(ChangeEventSchema.parse({ topic })).toEqual({ topic });
    expect(ChangeEventSchema.safeParse({ topic, id: crypto.randomUUID() }).success).toBe(false);
  }
});
