import { EventType, type BaseEvent } from "@ag-ui/core";

/** Keep at most one short assistant message and publish it only when the notice succeeds. */
export function createTaskNoticeReply(admitSnapshot: (frame: BaseEvent) => BaseEvent | null) {
  const maxCharacters = 2_000;
  const topLevel = new Set<string>();
  let messageId: string | undefined;
  let text = "";
  let snapshot = "";
  return (frame: BaseEvent): BaseEvent[] => {
    const incoming = frame as BaseEvent & { messageId?: string; role?: string; subagentRunId?: string; delta?: string; outcome?: { type: string } };
    const id = incoming.messageId;
    switch (incoming.type) {
      case EventType.TEXT_MESSAGE_START:
        if (id && incoming.role === "assistant" && !incoming.subagentRunId) {
          messageId ??= id;
          topLevel.add(id);
          if (text && text.length < maxCharacters) text += "\n\n";
        }
        return [];
      case EventType.TEXT_MESSAGE_CONTENT:
        if (id && topLevel.has(id) && typeof incoming.delta === "string") {
          text += incoming.delta.slice(0, Math.max(0, maxCharacters - text.length));
        }
        return [];
      case EventType.TEXT_MESSAGE_END:
        if (id) topLevel.delete(id);
        return [];
      case EventType.MESSAGES_SNAPSHOT: {
        const accepted = admitSnapshot(frame) as (BaseEvent & {
          messages: { id: string; role: string; content?: string; toolCalls?: { id: string; function: { name: string } }[] }[];
        }) | null;
        if (!accepted) return [];
        const replies = accepted.messages.filter(({ role }) => role === "assistant");
        for (const reply of replies) {
          const call = reply.toolCalls?.[0];
          if (call) return [{ type: EventType.TOOL_CALL_START, toolCallId: call.id, toolCallName: call.function.name } as BaseEvent];
          messageId ??= reply.id;
        }
        snapshot = replies.map(({ content }) => content ?? "").join("\n\n").slice(0, maxCharacters);
        return [];
      }
      case EventType.RUN_FINISHED: {
        text = (text.trim() ? text : snapshot).slice(0, maxCharacters).replace(/[\uD800-\uDBFF]$/, "").trim();
        if (!messageId || !text || (incoming.outcome && incoming.outcome.type !== "success")) return [frame];
        return [
          { type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" } as BaseEvent,
          { type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta: text } as BaseEvent,
          { type: EventType.TEXT_MESSAGE_END, messageId } as BaseEvent,
          frame,
        ];
      }
      case EventType.TOOL_CALL_START:
      case EventType.RUN_ERROR:
      case EventType.RUN_STARTED:
        return [frame];
      default:
        return [];
    }
  };
}
