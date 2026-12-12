import { EventType, type BaseEvent } from "@ag-ui/core";

/** Hold only the ambiguous prefix. Ordinary routine output streams as soon as it differs. */
export function createRoutineReplyFilter() {
  let start: BaseEvent | undefined;
  let text = "";
  let content: BaseEvent | undefined;
  const flush = () => {
    const frames = start ? [start, ...(content ? [{ ...content, delta: text }] : [])] : [];
    start = undefined;
    content = undefined;
    text = "";
    return frames;
  };
  return (frame: BaseEvent): BaseEvent[] => {
    const incoming = frame as BaseEvent & { messageId?: string; role?: string; subagentRunId?: string; delta?: string };
    const pending = start as typeof incoming | undefined;
    if (pending && incoming.messageId === pending.messageId && incoming.type === EventType.TEXT_MESSAGE_CONTENT && typeof incoming.delta === "string") {
      content = frame;
      text += incoming.delta;
      const remainder = text.trimStart().replace(/^(?:NO_RESPONSE\s*)+/, "");
      if (text.length < 4096 && "NO_RESPONSE".startsWith(remainder)) return [];
      return flush();
    }
    const end = pending && incoming.type === EventType.TEXT_MESSAGE_END && incoming.messageId === pending.messageId;
    const silent = start && /^(?:NO_RESPONSE\s*)+$/.test(text.trim()) && (end || frame.type === EventType.RUN_FINISHED);
    const preceding = flush();
    if (silent) return end ? [] : [frame];
    if (incoming.type === EventType.TEXT_MESSAGE_START && incoming.role === "assistant" && !incoming.subagentRunId) {
      start = incoming;
      return preceding;
    }
    return [...preceding, frame];
  };
}
