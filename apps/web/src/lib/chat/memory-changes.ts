import type { BotMemoryChange, MemoryChangeThreadEvent, ThreadHistoryResponse } from "@ownbot/contracts";

/**
 * The memory changes of each completed turn, keyed by the message they show under: the turn's last
 * assistant message with text, else its last assistant message.
 * A turn whose messages are gone shows none.
 */
export function memoryChangesByMessage(
  history: Pick<ThreadHistoryResponse, "messages" | "memoryChanges">, origin?: MemoryChangeThreadEvent["origin"],
): Map<string, BotMemoryChange[]> {
  const result = new Map<string, BotMemoryChange[]>();
  for (const event of history.memoryChanges ?? []) {
    if (event.origin !== origin || event.changes.length === 0) continue;
    const turn = history.messages.filter((message) => message.runId === event.runId && message.role === "assistant");
    const anchor = turn.filter((message) => message.content.trim() !== "").at(-1) ?? turn.at(-1);
    if (anchor) result.set(anchor.id, [...(result.get(anchor.id) ?? []), ...event.changes]);
  }
  return result;
}

/** The line's summary, such as "Memory changed: 2 remembered, 1 forgotten". */
export function memoryChangesSummary(changes: readonly BotMemoryChange[], origin?: MemoryChangeThreadEvent["origin"]): string {
  const count = (action: BotMemoryChange["action"]) => changes.filter((change) => change.action === action).length;
  const parts = [
    [count("added"), "remembered"],
    [count("updated"), "updated"],
    [count("forgotten"), "forgotten"],
  ].filter(([n]) => (n as number) > 0).map(([n, label]) => `${n} ${label}`);
  return `Memory changed${origin === "review" ? " (review)" : ""}: ${parts.join(", ")}`;
}

export const MEMORY_CHANGE_LABELS: Record<BotMemoryChange["action"], string> = {
  added: "Remembered",
  updated: "Updated",
  forgotten: "Forgot",
};
