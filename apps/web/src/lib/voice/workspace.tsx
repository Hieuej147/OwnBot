import { createContext, useContext, useSyncExternalStore, type ReactNode } from "react";
import { useAuiState } from "@assistant-ui/react";
import type { ChatVoice } from "./chat-voice";

export function createVoiceWorkspace() {
  const threads = new Map<string, ChatVoice>();
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  return {
    threads, inCall: false,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    register(id: string, voice: ChatVoice) {
      threads.set(id, voice);
      notify();
      return () => { if (threads.get(id) === voice) threads.delete(id); notify(); };
    },
  };
}

export type VoiceWorkspace = ReturnType<typeof createVoiceWorkspace>;
const VoiceContext = createContext<VoiceWorkspace | null>(null);

export function VoiceWorkspaceProvider({ workspace, children }: { workspace: VoiceWorkspace; children: ReactNode }) {
  return <VoiceContext.Provider value={workspace}>{children}</VoiceContext.Provider>;
}

export function useVoiceWorkspace() { return useContext(VoiceContext); }
const noSubscription = () => () => {};

export function useChatVoice() {
  const workspace = useVoiceWorkspace();
  const id = useAuiState((state) => state.threadListItem.id);
  return useSyncExternalStore(workspace?.subscribe ?? noSubscription, () => workspace?.threads.get(id));
}
