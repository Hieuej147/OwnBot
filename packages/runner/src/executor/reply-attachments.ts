import { EventType, type BaseEvent } from "@ag-ui/core";
import { MESSAGE_ATTACHMENTS_EVENT, type Attachment } from "@ownbot/contracts";

export function createReplyAttachments(source?: {
  list: () => Promise<Attachment[]>;
  openReply: (id: string, frames: BaseEvent[]) => Promise<boolean>;
}) {
  let messageId: string | undefined;
  return {
    recordMessage(id: string, frame: BaseEvent) {
      if (!(frame as { subagentRunId?: string }).subagentRunId) messageId = id;
    },
    async finish(frames: BaseEvent[]): Promise<BaseEvent[]> {
      if (!source) return frames;
      const attachments = await source.list();
      if (!attachments.length) return frames;
      if (!messageId) {
        const id = crypto.randomUUID();
        if (!await source.openReply(id, [
          { type: EventType.TEXT_MESSAGE_START, messageId: id, role: "assistant" } as BaseEvent,
          { type: EventType.TEXT_MESSAGE_END, messageId: id } as BaseEvent,
        ])) return frames;
        messageId = id;
      }
      return [...frames.slice(0, -1), {
        type: EventType.CUSTOM, name: MESSAGE_ATTACHMENTS_EVENT, messageId, value: attachments,
      } as BaseEvent, frames.at(-1)!];
    },
  };
}
