import { expect, test } from "vitest";
import { readChannelTaskPacket } from "./channel-packet";

test("a group task's turn input reads as who asked, where and what; other text is left alone", () => {
  const packet = JSON.stringify({ type: "ownbot.channel_task", channel: { name: "Launch" }, task: { requestedBy: { name: "Writer" } }, otherMembersAnsweringThisRequest: ["Editor"],
    request: { text: "@[Editor](bot:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb) please review", author: { kind: "bot", name: "Writer" } } });
  expect(readChannelTaskPacket(packet)).toEqual({ channelName: "Launch", from: "Writer", text: "@Editor please review", requestedBy: "Writer", peers: ["Editor"] });
  expect(readChannelTaskPacket("hello")).toBeNull();
  expect(readChannelTaskPacket("{\"type\":\"ownbot.channel_task\", broken")).toBeNull();
});
