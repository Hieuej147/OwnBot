import { EventType, type BaseEvent } from "@ag-ui/client";

type Fields = Record<string, unknown>;

interface KnownMessage {
  id: string;
  toolCalls?: readonly { id: string }[] | undefined;
}

/**
 * A remote agent may send a whole-thread MESSAGES_SNAPSHOT. The server admits only this run's
 * messages, so importing that partial snapshot as a whole thread removes earlier messages in
 * react-ag-ui. Convert the admitted rows into incremental events for that client's run reducer.
 * The server's snapshot and event log remain the source of truth for persistence and reload.
 */
export function createSnapshotNormalizer(history: readonly KnownMessage[] = []) {
  const oldMessages = new Set(history.map((message) => message.id));
  const oldCalls = new Set(history.flatMap((message) => message.toolCalls?.map((call) => call.id) ?? []));
  const seenMessages = new Set<string>();
  const seenCalls = new Set<string>();
  const seenResults = new Set<string>();
  const snapshotCalls = new Set<string>();
  const textSent = new Map<string, string>();
  const textStreamed = new Map<string, string>();
  const duplicateStreamCalls = new Set<string>();

  const frame = (type: EventType, fields: Fields): BaseEvent => ({ type, ...fields }) as BaseEvent;
  const lane = (message: Fields): Fields =>
    typeof message.subagentRunId === "string" ? { subagentRunId: message.subagentRunId } : {};

  return (event: BaseEvent): BaseEvent[] => {
    const fields = event as unknown as Fields;
    if (event.type === EventType.RUN_STARTED) {
      seenMessages.clear();
      seenCalls.clear();
      seenResults.clear();
      snapshotCalls.clear();
      textSent.clear();
      textStreamed.clear();
      duplicateStreamCalls.clear();
      return [event];
    }
    if (event.type === EventType.TEXT_MESSAGE_START) {
      seenMessages.add(fields.messageId as string);
      return [event];
    }
    if (event.type === EventType.TEXT_MESSAGE_CONTENT) {
      const id = fields.messageId as string;
      const raw = (textStreamed.get(id) ?? "") + (fields.delta as string);
      textStreamed.set(id, raw);
      const sent = textSent.get(id) ?? "";
      if (sent.startsWith(raw)) return [];
      const delta = raw.startsWith(sent) ? raw.slice(sent.length) : (fields.delta as string);
      textSent.set(id, sent + delta);
      return delta ? [frame(EventType.TEXT_MESSAGE_CONTENT, { ...fields, delta })] : [];
    }
    if (event.type === EventType.TOOL_CALL_START) {
      const id = fields.toolCallId as string;
      if (snapshotCalls.has(id)) {
        duplicateStreamCalls.add(id);
        return [];
      }
      seenCalls.add(id);
      return [event];
    }
    if (event.type === EventType.TOOL_CALL_ARGS || event.type === EventType.TOOL_CALL_END) {
      const id = fields.toolCallId as string;
      if (!duplicateStreamCalls.has(id)) return [event];
      if (event.type === EventType.TOOL_CALL_END) duplicateStreamCalls.delete(id);
      return [];
    }
    if (event.type === EventType.TOOL_CALL_RESULT) {
      const id = fields.toolCallId as string;
      if (seenResults.has(id)) return [];
      seenResults.add(id);
      return [event];
    }
    if (event.type !== EventType.MESSAGES_SNAPSHOT) return [event];

    const output: BaseEvent[] = [];
    const messages = fields.messages as Fields[];
    for (const message of messages) {
      const id = message.id as string;
      if (oldMessages.has(id)) continue;
      if (message.role === "assistant") {
        const scope = lane(message);
        const content = typeof message.content === "string" ? message.content : "";
        const sent = textSent.get(id) ?? "";
        if (content.startsWith(sent) && content.length > sent.length) {
          output.push(frame(EventType.TEXT_MESSAGE_START, { messageId: id, role: "assistant", ...scope }));
          output.push(frame(EventType.TEXT_MESSAGE_CONTENT, { messageId: id, delta: content.slice(sent.length), ...scope }));
          output.push(frame(EventType.TEXT_MESSAGE_END, { messageId: id, ...scope }));
          textSent.set(id, content);
          seenMessages.add(id);
        }
        const calls = (message.toolCalls as Array<{ id: string; function: { name: string; arguments: string } }> | undefined) ?? [];
        if (calls.length === 0 && !seenMessages.has(id)) {
          output.push(frame(EventType.TEXT_MESSAGE_START, { messageId: id, role: "assistant", ...scope }));
          output.push(frame(EventType.TEXT_MESSAGE_END, { messageId: id, ...scope }));
          seenMessages.add(id);
        }
        for (const call of calls) {
          if (seenCalls.has(call.id) || oldCalls.has(call.id)) continue;
          output.push(frame(EventType.TOOL_CALL_START, {
            toolCallId: call.id,
            toolCallName: call.function.name,
            parentMessageId: id,
            ...scope,
          }));
          output.push(frame(EventType.TOOL_CALL_ARGS, { toolCallId: call.id, delta: call.function.arguments, ...scope }));
          output.push(frame(EventType.TOOL_CALL_END, { toolCallId: call.id, ...scope }));
          seenCalls.add(call.id);
          snapshotCalls.add(call.id);
        }
      } else if (message.role === "tool" && typeof message.toolCallId === "string" && !seenResults.has(message.toolCallId)) {
        output.push(frame(EventType.TOOL_CALL_RESULT, {
          messageId: id,
          toolCallId: message.toolCallId,
          content: message.content,
          role: "tool",
          ...lane(message),
        }));
        seenResults.add(message.toolCallId);
      }
    }
    return output;
  };
}
