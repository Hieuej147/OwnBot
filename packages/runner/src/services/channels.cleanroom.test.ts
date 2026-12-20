import { expect, test } from "vitest";
import { mentionTag } from "@ownbot/contracts";
import type { ChannelTaskContext } from "@ownbot/db";
import { CHANNEL_DATA_MARKER, channelTaskMessage } from "./channels.ts";

test("a continuation receives attributed history, its reply target and dependency results", () => {
  const channel = { id: crypto.randomUUID(), name: "Lab", instructions: "Find gaps", leadBotId: null };
  const recipient = { botId: crypto.randomUUID(), name: "Auditor" };
  const peer = { botId: crypto.randomUUID(), name: "Clerk" };
  const userId = crypto.randomUUID();
  const earlier = {
    id: crypto.randomUUID(), seq: 5, createdAt: new Date("2030-02-01T04:00:00Z"),
    channelId: channel.id, userId, authorKind: "person" as const, authorUserId: userId,
    authorBotId: null, authorName: null, sourceMessageIds: null, attachments: null, text: "Start an inventory.", kind: "message" as const, replyToMessageId: null,
  };
  const request = { ...earlier, seq: 8, id: crypto.randomUUID(), text: `${mentionTag(recipient.name, recipient.botId)} Check the count.`, replyToMessageId: earlier.id };
  const context: ChannelTaskContext = {
    channel, recipient, members: [peer], task: { id: crypto.randomUUID(), kind: "continuation", rootInitiator: "person", resources: ["browser"], requestedBy: peer },
    peers: [peer.name], dependencies: [{ member: peer.name, status: "completed", answer: "Twelve items" }],
    memories: ["Red stickers mark holds."], isolated: true, summary: "The old inventory was incomplete.",
    earlierOmitted: true, history: [earlier], replyTo: earlier, request,
  };
  const prompt = channelTaskMessage(context);
  const encoded = prompt.slice(prompt.indexOf(CHANNEL_DATA_MARKER) + CHANNEL_DATA_MARKER.length).trimStart().split("\n")[0]!;
  expect(JSON.parse(encoded)).toMatchObject({
    type: "ownbot.channel_task", channel, recipient, task: { kind: "continuation", requestedBy: peer, resources: ["browser"] },
    isolated: true, earlierMessagesOmitted: true, otherMembersAnsweringThisRequest: [peer.name],
    partsThisWaitedFor: context.dependencies, savedGroupMemories: context.memories, summaryOfEarlierMessages: context.summary,
    requestRepliesTo: { id: earlier.id, author: { kind: "person", userId } },
    history: [{ id: earlier.id, seq: earlier.seq }], request: { replyToMessageId: earlier.id, text: "@Auditor Check the count." },
  });
});
