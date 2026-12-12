import { EventType, type BaseEvent } from "@ag-ui/core";
import { MESSAGE_ATTACHMENTS_EVENT, type Attachment } from "@ownbot/contracts";
import { expect, test, vi } from "vitest";
import { createReplyAttachments } from "./reply-attachments.ts";

const terminal = { type: EventType.RUN_FINISHED };
const file: Attachment = {
  artifactId: "db5c231f-bde7-41df-8039-1f315923fc4e", name: "notes.txt", mediaType: "text/plain", sizeBytes: 12,
};

test("reply files attach before the terminal frame to the latest top-level assistant message", async () => {
  const openReply = vi.fn();
  const reply = createReplyAttachments({ list: async () => [file], openReply });
  reply.recordMessage("old", { type: EventType.TEXT_MESSAGE_START });
  reply.recordMessage("latest", { type: EventType.TOOL_CALL_START });
  reply.recordMessage("child", { type: EventType.TEXT_MESSAGE_START, subagentRunId: "agent" } as BaseEvent);

  expect(await reply.finish([terminal])).toEqual([
    { type: EventType.CUSTOM, name: MESSAGE_ATTACHMENTS_EVENT, messageId: "latest", value: [file] },
    terminal,
  ]);
  expect(openReply).not.toHaveBeenCalled();
});

test("an attachment-only reply creates an assistant message before linking files", async () => {
  const openReply = vi.fn(async () => true);
  const reply = createReplyAttachments({ list: async () => [file], openReply });
  const frames = await reply.finish([terminal]);
  const messageId = (frames[0] as { messageId?: string }).messageId;
  expect(messageId).toEqual(expect.any(String));
  expect(openReply).toHaveBeenCalledWith(messageId, [
    { type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" },
    { type: EventType.TEXT_MESSAGE_END, messageId },
  ]);
  expect(frames).toEqual([
    { type: EventType.CUSTOM, name: MESSAGE_ATTACHMENTS_EVENT, messageId, value: [file] },
    terminal,
  ]);
});

test("a refused reply message leaves the terminal frames intact", async () => {
  const reply = createReplyAttachments({ list: async () => [file], openReply: async () => false });
  const frames = [terminal];
  expect(await reply.finish(frames)).toBe(frames);
});
