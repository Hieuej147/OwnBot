import { TOOL_RESULT_MAX_BYTES } from "@ownbot/contracts";
import type { ChannelMessageRow } from "@ownbot/db";
import { expect, test } from "vitest";
import { boundChannelHistoryPage, channelHistoryMessagePart } from "./channel-history.ts";

function message(seq: number, text: string): ChannelMessageRow {
  return {
    id: `message-${seq}`, seq, text, userId: "owner", channelId: "group", authorKind: "bot", authorBotId: "bot",
    sourceMessageIds: null, attachments: null, authorUserId: null, authorName: "Member", kind: "message", replyToMessageId: null, createdAt: new Date(0),
  };
}

test("the text budget keeps the newest messages and the cursor picks up at the oldest message shown", () => {
  const rows = [message(1, "a".repeat(8_001)), message(2, "b".repeat(8_000)), message(3, "c".repeat(15_000))];
  const page = boundChannelHistoryPage(rows, null, new Map([[rows[2]!.id, [{ id: "task", recipientBotId: "bot", status: "queued" }]]]));
  expect(page.messages.map(({ seq }) => seq)).toEqual([2, 3]);
  expect(page.olderBefore).toBe(2);
  expect(page.tasks[0]).toMatchObject({ taskId: "task", text: "c".repeat(1_000) });

  const last = boundChannelHistoryPage(rows.slice(0, 1), null, new Map([[rows[0]!.id, [{ id: "another", recipientBotId: "bot", status: "queued" }]]]));
  expect(last.olderBefore).toBeNull();
  expect(last.tasks[0]?.text).toHaveLength(2_000);
});

test("a cut message keeps both ends and offset reads reconstruct the full display text", () => {
  const text = "a".repeat(15_999) + "🧪" + "b".repeat(12_000);
  const row = message(1, text);
  const page = boundChannelHistoryPage([row], 1, new Map());
  expect(page.messages[0]?.text).toHaveLength(16_000);
  expect(page.messages[0]?.text).toMatch(/^a+\n\[Middle omitted\]\nb+$/);
  expect(page.cutMessages).toEqual([{ messageId: row.id, totalCharacters: text.length, offset: 12_000 }]);
  const first = channelHistoryMessagePart(row, 0);
  expect(first.nextOffset).toBe(15_999);
  const rest = channelHistoryMessagePart(row, first.nextOffset!);
  expect(first.message.text + rest.message.text).toBe(text);
  expect(rest.nextOffset).toBeNull();
  expect(channelHistoryMessagePart(row, text.length + 100)).toMatchObject({ message: { text: "" }, offset: text.length, nextOffset: null });
});

test("multibyte and escaped text stays within the tool result's byte cap", () => {
  const control = message(1, "\u0010".repeat(16_000));
  const unicode = message(2, "漢".repeat(16_000));
  const page = boundChannelHistoryPage([control, unicode], null, new Map());
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(TOOL_RESULT_MAX_BYTES);
  expect(page.olderBefore).toBe(2);
  const first = channelHistoryMessagePart(control, 0);
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(TOOL_RESULT_MAX_BYTES);
  const rest = channelHistoryMessagePart(control, first.nextOffset!);
  expect(first.message.text + rest.message.text).toBe(control.text);
});

test("history and single-message reads carry public attachment metadata", () => {
  const file = { artifactId: crypto.randomUUID(), name: "report.md", mediaType: "text/markdown" as const, sizeBytes: 2_147_483_648 };
  const row = { ...message(1, "Report"), attachments: [file] };
  expect(channelHistoryMessagePart(row, 0).message.attachments).toEqual([file]);
  expect(boundChannelHistoryPage([row], null, new Map()).messages[0]?.attachments).toEqual([file]);
});
