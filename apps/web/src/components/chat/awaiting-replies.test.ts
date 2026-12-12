import { expect, test } from "vitest";
import type { BotMailboxEntry, ThreadHistoryMessage } from "@ownbot/contracts";
import { awaitingRows } from "./awaiting-replies";

const base = { senderBotId: crypto.randomUUID(), senderName: "Lead", discardReason: null, recipientBotId: crypto.randomUUID() } as const;

function outbound(text: string, progress: BotMailboxEntry["progress"], createdAt = "2026-11-26T10:00:00.000Z"): BotMailboxEntry {
  return { ...base, deliveryId: crypto.randomUUID(), direction: "outbound", status: progress === "asked" ? "queued" : "admitted", expectsReply: true, text, createdAt, recipientName: text.split(" ")[0]!, progress };
}

function person(createdAt: string): ThreadHistoryMessage {
  return { id: crypto.randomUUID(), parentId: null, role: "user", content: "Next step", createdAt, reactions: [] };
}

test("lists the requests still waiting, newest last, and drops answered or stopped ones", () => {
  const asked = outbound("Builder build it", "asked");
  const working = outbound("Checker check it", "working");
  const replied = outbound("Writer write it", "replied");
  const stopped = outbound("Tester test it", "stopped");
  const notice = { ...outbound("Builder note", "delivered"), expectsReply: false };
  // The mailbox is newest first, as the server sends it.
  expect(awaitingRows({ messages: [], mailbox: [stopped, replied, working, asked, notice] })).toEqual([
    { id: asked.deliveryId, recipientName: "Builder", state: "asked", text: "Builder build it" },
    { id: working.deliveryId, recipientName: "Checker", state: "working", text: "Checker check it" },
  ]);
});

test("keeps a reply held for its siblings, and a failure until the person writes again", () => {
  const replied = outbound("Writer write it", "replied");
  const held: BotMailboxEntry = {
    ...base, deliveryId: crypto.randomUUID(), direction: "inbound", status: "queued", expectsReply: false, text: "Done",
    createdAt: "2026-11-26T10:01:00.000Z", replyToMessageId: replied.deliveryId, recipientName: "Lead", progress: "asked",
  };
  const failed = outbound("Checker check it", "failed", "2026-11-26T10:00:00.000Z");
  const rows = (messages: ThreadHistoryMessage[]) => awaitingRows({ messages, mailbox: [held, failed, replied] }).map((row) => row.state);
  expect(rows([])).toEqual(["replied", "failed"]);
  expect(rows([person("2026-11-26T09:00:00.000Z")])).toEqual(["replied", "failed"]);
  expect(rows([person("2026-11-26T11:00:00.000Z")])).toEqual(["replied"]);
});
