import { ComposerPrimitive, useAuiState, type ThreadRuntime } from "@assistant-ui/react-native";
import { EnqueueChatMessageSchema, type PendingChatQueueItem, type ThreadRecord } from "@ownbot/contracts";
import { preparedChatAttachments } from "@ownbot/client-core";
import { uuid } from "expo";
import { useEffect, useLayoutEffect, useRef, useState, type Ref } from "react";
import { Pressable, View } from "react-native";
import { Text } from "../shared/text";
import { foregroundRequest } from "../../lib/api/host";
import { HostResponseError } from "../../lib/api/json";
import { useThreadWaiting } from "../../lib/approvals/use-thread-waiting";
import { enqueueChatMessage } from "../../lib/chat/chat-queue";
import { useMobileAttachmentDraft } from "../../lib/files/chat-attachment-drafts";
import { useSession } from "../../lib/session/session";
import { useSessionServices } from "../../lib/session/session-root";
import { useDictation, useVoiceStatus } from "../../lib/voice/use-voice";
import { PendingAnswers } from "../approvals/pending-answers";
import { Icon } from "../shared/icon";
import { Button } from "../shared/button";
import { DictationButton, DictationStatus } from "../voice/dictation-button";
import { ComposerFiles } from "./composer-files";
import { QueuedChatMessages } from "./queued-chat-messages";

const button = "size-11 items-center justify-center rounded-full bg-primary active:opacity-80 disabled:opacity-40";

export function ChatComposer({ thread, runtime, ready, historyVersion, canStop, stop, foreground, queue, onSend, approvalLink }: {
  thread: ThreadRecord; runtime: ThreadRuntime; ready: boolean; historyVersion: number; canStop: boolean; stop: () => void;
  foreground?: AbortSignal; queue?: readonly PendingChatQueueItem[];
  onSend: () => void;
  approvalLink?: Ref<(id: string) => void>;
}) {
  const composer = runtime.composer;
  const running = useAuiState((state) => state.thread.isRunning);
  const empty = useAuiState((state) => state.composer.text.trim() === "");
  const { drafts, attachmentDrafts } = useSessionServices();
  const { request } = useSession();
  const uploads = useMobileAttachmentDraft(thread.id, thread.botId, foreground);
  const [sources, setSources] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string>();
  const queueAttempt = useRef<{ key: string; messageId: string } | undefined>(undefined);
  const sendScope = useRef<AbortSignal | undefined>(undefined);
  const { awaiting, pending } = useThreadWaiting(thread.id);
  const voice = useVoiceStatus().data?.enabled === true;
  const dictation = useDictation(thread.botId, thread.id, (spoken) => {
    const typed = composer.getState().text.trimEnd();
    composer.setRunConfig({ custom: { voice: true } });
    composer.setText(typed ? `${typed} ${spoken}` : spoken);
  });
  const disabled = !ready || awaiting;
  const cannotSend = disabled || sending || Boolean(uploads.blocked) || (empty && !uploads.files.length);

  useEffect(() => {
    if (!foreground || foreground.aborted) return;
    const controller = new AbortController();
    sendScope.current = AbortSignal.any([foreground, controller.signal]);
    return () => { controller.abort(); sendScope.current = undefined; };
  }, [foreground, thread.id]);

  useLayoutEffect(() => {
    const saved = drafts.get(thread.id);
    if (saved && !composer.getState().text) composer.setText(saved);
    return composer.subscribe(() => {
      const value = composer.getState().text;
      if (value) drafts.set(thread.id, value);
      else {
        drafts.delete(thread.id);
        if (composer.getState().runConfig.custom) composer.setRunConfig({});
      }
    });
  }, [composer, drafts, thread.id]);

  function append(text: string, voice: true | undefined, artifactIds: string[]) {
    composer.setText("");
    const prepared = preparedChatAttachments(uploads.files).filter(({ artifactId }) => artifactIds.includes(artifactId));
    return runtime.append({ role: "user", content: [{ type: "text", text }],
      metadata: { custom: { ...(voice ? { voice: true } : {}), ...(prepared.length ? { attachments: prepared } : {}) } },
      runConfig: { custom: { ...(voice ? { voice } : {}), ...(artifactIds.length ? { artifactIds } : {}) } },
    });
  }

  async function send() {
    const signal = sendScope.current;
    if (cannotSend || !signal || signal.aborted) return;
    const { text, runConfig } = composer.getState();
    const voice = runConfig.custom?.voice === true ? true : undefined;
    const artifactIds = uploads.files.flatMap((file) => file.artifactId ?? []);
    const key = JSON.stringify([text, voice, artifactIds]);
    const previous = queueAttempt.current?.key === key ? queueAttempt.current : undefined;
    setSendError(undefined);
    setSources(false);
    if (!runtime.getState().isRunning && !previous) {
      onSend();
      if (!artifactIds.length) composer.send();
      else await Promise.resolve(append(text, voice, artifactIds)).catch(() => {});
      return;
    }
    const messageId = previous?.messageId ?? uuid.v4();
    if (!EnqueueChatMessageSchema.safeParse({ messageId, text, voice, artifactIds }).success) {
      setSendError("Enter a message of at most 100,000 characters.");
      return;
    }
    onSend();
    queueAttempt.current = { key, messageId };
    if (artifactIds.length) attachmentDrafts.sending(thread.id, messageId, artifactIds);
    setSending(true);
    try {
      const status = await enqueueChatMessage(foregroundRequest(request, signal), thread.id, { messageId, text, voice, artifactIds }, signal);
      queueAttempt.current = undefined;
      if (status === "accepted") {
        attachmentDrafts.admitted(thread.id, messageId);
        if (composer.getState().text === text) composer.setText("");
      } else if (!runtime.getState().isRunning) {
        void Promise.resolve(append(text, voice, artifactIds)).catch(() => {});
      } else setSendError("The turn ended. Send your message again.");
    } catch (error) {
      if (error instanceof HostResponseError && error.status === 404) {
        attachmentDrafts.missing(thread.id, messageId);
        queueAttempt.current = undefined;
      }
      if (!signal.aborted) setSendError("Could not confirm the queued message. Check the chat or try again.");
    } finally {
      setSending(false);
    }
  }

  return <View className="shrink gap-2 bg-background px-3 pb-3 pt-1.5">
    <PendingAnswers key={thread.id} ref={approvalLink} thread={thread} {...pending} running={running} ready={ready} historyVersion={historyVersion} />
    {voice && dictation && <DictationStatus dictation={dictation} />}
    {queue?.length ? <QueuedChatMessages threadId={thread.id} queue={queue} foreground={foreground} /> : null}
    <ComposerFiles draft={uploads} disabled={!foreground || sending} />
    {sendError && <Text accessibilityRole="alert" className="text-sm text-destructive">{sendError}</Text>}
    {sources && uploads.enabled && <View className="flex-row flex-wrap gap-2">
      <Button label="Photo library" disabled={!foreground} secondary onPress={() => { setSources(false); void uploads.pick("photos"); }} />
      <Button label="Camera" disabled={!foreground} secondary onPress={() => { setSources(false); void uploads.pick("camera"); }} />
      <Button label="Files" disabled={!foreground} secondary onPress={() => { setSources(false); void uploads.pick("documents"); }} />
    </View>}
    <View className="flex-row items-end gap-1 rounded-[28px] border border-border bg-card p-1.5 shadow-sm">
      {uploads.enabled && <Pressable accessibilityRole="button" accessibilityLabel="Attach files" accessibilityState={{ expanded: sources, disabled: disabled || uploads.picking }}
        disabled={disabled || uploads.picking || sending} onPress={() => setSources((open) => !open)}
        className="size-11 items-center justify-center rounded-full active:bg-muted disabled:opacity-40">
        <Icon name="plus" className="text-foreground" />
      </Pressable>}
      <ComposerPrimitive.Input accessibilityLabel="Message" testID="chat-input" placeholder="Message…" multiline
        editable={!disabled && !sending} submitMode="none" placeholderTextColorClassName="accent-muted-foreground"
        className="max-h-36 min-h-11 flex-1 px-2.5 py-2.5 text-base text-foreground" />
      {voice && dictation && !running && <DictationButton dictation={dictation} disabled={disabled} />}
      {/* One button: Stop while a reply runs and nothing is typed; typing turns it back into Send (queued). */}
      {running && empty && !uploads.files.length
        ? <Pressable key="stop" accessibilityRole="button" accessibilityLabel="Stop" accessibilityState={{ disabled: !canStop }}
          testID={canStop ? "chat-stop" : "chat-stop-pending"} onPress={stop} disabled={!canStop}
          className={button}>
          <Icon name="stop" className="text-primary-foreground" size={20} />
        </Pressable>
        : <Pressable key="send" accessibilityRole="button" disabled={cannotSend} accessibilityLabel={running ? "Queue message" : "Send"} testID="chat-send"
          accessibilityState={{ disabled: cannotSend }} onPress={() => { void send(); }} className={button}>
          <Icon name="send" className="text-primary-foreground" />
        </Pressable>}
    </View>
  </View>;
}
