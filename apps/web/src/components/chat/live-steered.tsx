import { useSyncExternalStore } from "react";
import { TextMessagePartProvider, useAuiState } from "@assistant-ui/react";
import { liveSteered, subscribeLiveSteered } from "../../lib/chat/live-steered";
import BotMessageMarker from "./bot-message-marker";
import MarkdownText from "./markdown-text";

/**
 * The messages the running turn took in, shown as they arrive. The run's
 * history, reloaded when it ends, places each between the bot's steps and replaces these.
 */
export default function LiveSteered() {
  const threadId = useAuiState((state) => state.threadListItem.remoteId);
  const stored = useAuiState((state) => state.thread.messages);
  const live = useSyncExternalStore(subscribeLiveSteered, () => liveSteered(threadId));
  const messages = live.filter(({ messageId }) => !stored.some(({ id }) => id === messageId));
  if (messages.length === 0) return null;
  return (
    <div className="flex flex-col items-end gap-3">
      {messages.map((message) => (
        <div key={message.messageId} data-live-steered className="max-w-[80%] rounded-2xl bg-bubble-user px-3.5 py-2 text-sm leading-relaxed break-words whitespace-pre-wrap text-bubble-user-foreground">
          {message.botMessage && <BotMessageMarker origin={message.botMessage} />}
          {message.botMessage
            ? <TextMessagePartProvider text={message.text}><MarkdownText smooth={false} images="link" /></TextMessagePartProvider>
            : <p>{message.text}</p>}
        </div>
      ))}
    </div>
  );
}
