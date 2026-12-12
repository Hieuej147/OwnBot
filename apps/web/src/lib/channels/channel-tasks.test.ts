import { describe, expect, test } from "vitest";
import { CHANNEL_TASK_STATUSES, type ChannelMessage } from "@ownbot/contracts";
import { ApiError } from "../../api/client";
import { channelErrorText, historyMessages, isOpenTask, routingText, sendAttempt, taskStatusText } from "./channel-tasks";

const message = (seq: number, kind: "person" | "bot" = "person"): ChannelMessage => ({
  id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`, seq, text: `m${seq}`, kind: "message", replyToMessageId: null, tasks: [], routing: null, createdAt: "2026-11-19T00:00:00.000Z",
  author: kind === "person" ? { kind, userId: "11111111-1111-4111-8111-111111111111", name: "Owner" } : { kind, botId: "22222222-2222-4222-8222-222222222222", name: "Writer" },
});

describe("group task helpers", () => {
  test("a retry of the same text and reply keeps the operation id; anything else gets a new one", () => {
    let next = 0;
    const id = () => `op-${++next}`;
    const first = sendAttempt(null, { text: "Do it", replyToMessageId: null }, id);
    expect(first).toEqual({ operationId: "op-1", text: "Do it", replyToMessageId: null });
    expect(sendAttempt(first, { text: "Do it", replyToMessageId: null }, id)).toBe(first);
    expect(sendAttempt(first, { text: "Do it now", replyToMessageId: null }, id).operationId).toBe("op-2");
    expect(sendAttempt(first, { text: "Do it", replyToMessageId: "m1" }, id).operationId).toBe("op-3");
    // The default id fits the server's operation id pattern.
    expect(sendAttempt(null, { text: "x", replyToMessageId: null }).operationId).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
  });

  test("history pages, newest page first, read oldest first with each message once and its author kept", () => {
    const pages = [{ messages: [message(4), message(5, "bot")] }, { messages: [message(2, "bot"), message(3)] }, { messages: [message(1), message(2, "bot")] }];
    expect(historyMessages(pages).map((entry) => [entry.seq, entry.author.kind])).toEqual([[1, "person"], [2, "bot"], [3, "person"], [4, "person"], [5, "bot"]]);
    expect(historyMessages(undefined)).toEqual([]);
  });

  test("statuses say only what the contract says: waiting is said only when the server reports it", () => {
    expect(CHANNEL_TASK_STATUSES.filter(isOpenTask)).toEqual(["queued", "admitted"]);
    for (const status of CHANNEL_TASK_STATUSES) expect(taskStatusText({ status, discardReason: null })).not.toMatch(/approv/i);
    expect(taskStatusText({ status: "admitted", discardReason: null })).toBe("Working");
    expect(taskStatusText({ status: "admitted", discardReason: null, waitingForPerson: true })).toBe("Waiting for you");
    expect(taskStatusText({ status: "discarded", discardReason: "stopped" })).toBe("Stopped before it started");
    expect(taskStatusText({ status: "discarded", discardReason: "channel_archived" })).toContain("archived");
    expect(routingText("lead_pending", true)).toContain("lead");
    expect(routingText("note", true)).toContain("No bot was asked");
    expect(routingText("note", false)).toBeNull();
    expect(routingText("addressed", true)).toBeNull();
    expect(taskStatusText({ status: "completed", discardReason: "result_unwritable" })).toContain("can no longer post");
    expect(taskStatusText({ status: "discarded", discardReason: "recipient_unavailable" })).toContain("Not sent");
  });

  test("errors read the server's code; no answer at all says the server was not reached", () => {
    expect(channelErrorText(new ApiError("x", 409, { error: "not_channel_member" }))).toBe("That bot is not a member of this group.");
    expect(channelErrorText(new ApiError("x", 503, null))).toBe("The server answered 503. Try again.");
    expect(channelErrorText(new TypeError("Failed to fetch"))).toBe("Could not reach the server. Try again.");
  });
});
