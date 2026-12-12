import { createContext, useContext, type ReactNode } from "react";

/** The bot whose chats a workspace shows, for parts of the chat that act on the bot (Always allow). */
const ChatBotContext = createContext<string | null>(null);

export function ChatBotProvider({ botId, children }: { botId: string; children: ReactNode }) {
  return <ChatBotContext.Provider value={botId}>{children}</ChatBotContext.Provider>;
}

export function useChatBotId(): string {
  const botId = useContext(ChatBotContext);
  if (!botId) throw new Error("useChatBotId must be used inside ChatBotProvider");
  return botId;
}
