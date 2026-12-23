import { SEND_BOT_MESSAGE_TOOL, SEND_TO_CHANNEL_TOOL, TOOL_CALL } from "@ownbot/contracts";
import { expect, test } from "vitest";
import { approvalDetails } from "./approval-details.ts";

test("shows the destination origin without exposing the URL query", () => {
  expect(approvalDetails({ name: "fetch_url", arguments: '{"url":"https://docs.example.test/guide?token=private-example"}' }))
    .toEqual([{ label: "Destination", value: "https://docs.example.test" }]);
  expect(approvalDetails({ name: "web_fetch", arguments: '{"url":"https://user:password@docs.example.test/"}' })).toEqual([]);
});

test("shows the exact message and all known recipients of a wrapped bot call", () => {
  const a = crypto.randomUUID();
  const b = crypto.randomUUID();
  const args = { recipientAgentIds: [a, b], text: "Review this", paths: ["report.txt"] };
  const call = { name: TOOL_CALL, arguments: JSON.stringify({ id: SEND_BOT_MESSAGE_TOOL, arguments: args }) };
  expect(approvalDetails(call, (id) => id === a ? "Scout" : undefined)).toEqual([
    { label: "Recipients", value: `Scout, ${b}` },
    { label: "Message", value: "Review this" },
    { label: "Attachments", value: "report.txt" },
  ]);
});

test("identifies the group destination and when it will choose the recipients", () => {
  const channelId = crypto.randomUUID();
  expect(approvalDetails({ name: SEND_TO_CHANNEL_TOOL, arguments: JSON.stringify({ channelId, text: "Review this" }) })).toEqual([
    { label: "Destination", value: channelId },
    { label: "Recipients", value: "Assigned by the group" },
    { label: "Message", value: "Review this" },
  ]);
  expect(approvalDetails({ name: SEND_TO_CHANNEL_TOOL, arguments: "{}" })).toEqual([]);
});

test("shows the desktop destination and mode before a file write", () => {
  const detail = approvalDetails({
    name: "my_computer_write_file",
    arguments: JSON.stringify({ path: "~/draft.txt", mode: "append", data: "Sample content", encoding: "text" }),
  });
  expect(detail).toEqual([
    { label: "Destination", value: "~/draft.txt" },
    { label: "Write mode", value: "append" },
  ]);
});
