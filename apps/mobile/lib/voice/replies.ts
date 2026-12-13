import type { ThreadMessage } from "@assistant-ui/react-native";
import { A2UI_PART_NAME } from "@ownbot/contracts";

export type Turn = { id: string };

/** Where the spoken turn is in the chat. The runtime gives the message its own ID, so the mark finds it first. */
export function turnIndex(messages: readonly ThreadMessage[], turn: Turn | undefined) {
  return turn ? messages.findIndex((message) => message.id === turn.id || message.metadata.custom.voiceCallTurn === turn.id) : -1;
}

export function lastPersonIndex(messages: readonly ThreadMessage[]) {
  const fromEnd = [...messages].reverse().findIndex((message) => message.role === "user" && !message.metadata.custom.botMessage);
  return fromEnd < 0 ? -1 : messages.length - 1 - fromEnd;
}

/** The bot's answers to the message at `anchor`, up to the person's next message. */
export function repliesAfter(messages: readonly ThreadMessage[], anchor: number) {
  const replies: { id: string; text: string; complete: boolean; visual: boolean }[] = [];
  for (const message of messages.slice(anchor + 1)) {
    if (message.role === "user" && !message.metadata.custom.botMessage) break;
    if (message.role !== "assistant") continue;
    replies.push({ id: message.id, text: message.content.map((part) => part.type === "text" ? part.text : "").join("\n"), complete: message.status.type === "complete",
      visual: message.content.some((part) => part.type === "image" || (part.type === "data" && part.name === A2UI_PART_NAME)) });
  }
  return replies;
}
