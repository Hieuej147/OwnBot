import { useState, type ReactNode } from "react";
import { AssistantRuntimeProvider, useRemoteThreadListRuntime } from "@assistant-ui/react";
import { createThreadListAdapter } from "../../lib/threads/thread-list-adapter";
import { ChatBotProvider } from "../../lib/chat/chat-bot";
import { ToolAppCatalog, useToolAppCatalog } from "../../lib/chat/tool-app-catalog";
import { createRunErrorStore, RunErrorProvider } from "../../lib/chat/run-errors";
import { createBotThreadRuntimeHook } from "../../lib/chat/use-bot-thread-runtime";
import { createVoiceWorkspace, VoiceWorkspaceProvider } from "../../lib/voice/workspace";
import { AttachmentDraftKey } from "../../lib/chat/attachment-drafts";

interface ChatWorkspaceProps {
  botId: string;
  /** A thread to open instead of a new chat; it is looked up among this bot's threads only. */
  initialThreadId?: string | undefined;
  draftKey?: string;
  /** The open thread's id, or undefined for a chat that has no thread yet. */
  onThreadIdChange?: ((threadId: string | undefined) => void) | undefined;
  children: ReactNode;
}

/**
 * The runtime of one bot: its thread list and the chat of the open thread. Remount it (key)
 * when botId changes, so nothing of one bot's threads can show under another bot.
 */
export default function ChatWorkspace({
  botId,
  initialThreadId,
  draftKey,
  onThreadIdChange,
  children,
}: ChatWorkspaceProps) {
  const adapter = useState(() => createThreadListAdapter(botId))[0];
  const runErrors = useState(createRunErrorStore)[0];
  const voice = useState(createVoiceWorkspace)[0];
  const runtimeHook = useState(() => createBotThreadRuntimeHook(botId, runErrors, voice))[0];
  const [threadId] = useState(initialThreadId);
  const apps = useToolAppCatalog(botId);

  const runtime = useRemoteThreadListRuntime({
    adapter,
    runtimeHook,
    threadId,
    onThreadIdChange,
  });

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ChatBotProvider botId={botId}>
        <AttachmentDraftKey.Provider value={draftKey}>
          <RunErrorProvider store={runErrors}><VoiceWorkspaceProvider workspace={voice}>
            <ToolAppCatalog.Provider value={apps}>{children}</ToolAppCatalog.Provider>
          </VoiceWorkspaceProvider></RunErrorProvider>
        </AttachmentDraftKey.Provider>
      </ChatBotProvider>
    </AssistantRuntimeProvider>
  );
}
