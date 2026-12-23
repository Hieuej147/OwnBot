import { useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent, type KeyboardEvent } from "react";
import { ComposerPrimitive, useAui, useAuiState } from "@assistant-ui/react";
import { useAgUiInterrupts, useAgUiSteerAway } from "@assistant-ui/react-ag-ui";
import { IconArrowUp, IconFile, IconPaperclip, IconPlayerStopFilled } from "@tabler/icons-react";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { getActiveRun, subscribeActiveRuns } from "../../lib/chat/active-run";
import { useQueryClient } from "@tanstack/react-query";
import { ARTIFACT_FILE_EXTENSIONS, ARTIFACT_MEDIA_TYPES, DEFAULT_BUSY_MESSAGE_MODE, EnqueueChatMessageSchema } from "@ownbot/contracts";
import { queryKeys } from "@ownbot/client-core";
import { changeChatMessage, enqueueChatMessage, isRefusedRequest, type ChatQueueAction } from "../../lib/chat/chat-queue";
import { useChatHistory } from "../../lib/threads/queries";
import { RunAdmissionUnknownError, RunNotAdmittedError } from "../../lib/chat/run-admission";
import { stopRun } from "../../lib/chat/stop-run";
import { QueuedMessages, UnconfirmedLeaveGuard, UnconfirmedMessage } from "./queued-messages";
import { useBotList } from "../../lib/bots/queries";
import { useChatBotId } from "../../lib/chat/chat-bot";
import { insertMention, mentionOptions, mentionQuery, preparedChatAttachments } from "@ownbot/client-core";
import MentionList from "../mentions/mention-list";
import ContextMenu from "./context-menu";
import DictationControl from "./dictation-control";
import { useChatVoice } from "../../lib/voice/workspace";
import { PageReplyContext } from "./page-reply";
import { useAttachmentDraft } from "../../lib/chat/attachment-drafts";
import { fileSize } from "../../lib/files/preview";

type DraftFiles = ReturnType<ReturnType<typeof useAttachmentDraft>["take"]>;
const pickerAccept = [...ARTIFACT_MEDIA_TYPES.filter((mediaType) => mediaType !== "application/octet-stream"), ...ARTIFACT_FILE_EXTENSIONS].join(",");

/**
 * Asks before a message is sent while the bot waits for an approval: sending it cancels the
 * waiting action, which is what the user gets instead of the runtime refusing the send.
 */
function SteerAwayDialog({ open, onConfirm, onClose }: { open: boolean; onConfirm: () => void; onClose: () => void }) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <DialogTitle>Send without answering?</DialogTitle>
        <DialogDescription>
          The bot is waiting for your approval. Sending this message cancels the waiting action, and the bot
          answers your message instead.
        </DialogDescription>
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            Keep waiting
          </Button>
          <Button onClick={onConfirm}>Cancel action and send</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The message box: a rounded, auto-growing textarea with a round send button. Enter sends;
 * Shift+Enter adds a line. While a run is in flight a message is sent to the host queue and Stop
 * ends the run. While an approval is pending, sending asks first (SteerAwayDialog).
 */
export default function Composer({ opening, canSteer, busyMessageMode, groupChat }: {
  opening: boolean; canSteer: boolean; busyMessageMode?: "queue" | "steer" | null; groupChat?: boolean;
}) {
  const aui = useAui();
  const voice = useChatVoice();
  const waiting = useAgUiInterrupts().length > 0;
  const running = useAuiState((state) => state.thread.isRunning);
  const loading = useAuiState((state) => state.thread.isLoading) || opening;
  const threadId = useAuiState((state) => state.threadListItem.remoteId);
  const activeRunId = useSyncExternalStore(subscribeActiveRuns, () => threadId ? getActiveRun(threadId) : undefined);
  const steerAway = useAgUiSteerAway();
  const [steering, setSteering] = useState<string | null>(null);
  const [stopError, setStopError] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const history = useChatHistory(threadId);
  const queued = history.data?.queue ?? [];
  const busy = running || Boolean(activeRunId || history.data?.activeRun);
  const loadingHistory = loading && !busy;
  const [queueError, setQueueError] = useState<string | null>(null);
  const [unconfirmed, setUnconfirmed] = useState<{ text: string; files: DraftFiles } | null>(null);
  const submitting = useRef(false);
  const idleFallback = useRef<{ threadId: string; text: string; voice: true | undefined; files: DraftFiles; restoreFiles(): void } | null>(null);
  const mounted = useRef(true);
  // Private chat mentions identify peers in the text. Contacting a peer requires a bot tool call.
  const botId = useChatBotId();
  const attachments = useAttachmentDraft(groupChat ? undefined : botId, threadId);
  const teammates = (useBotList().data ?? []).filter((bot) => bot.id !== botId && bot.runtime.kind === "cli");
  const botsById = new Map(teammates.map((bot) => [bot.id, bot]));
  const text = useAuiState((state) => state.composer.text);
  const hasDraft = text.trim() !== "" || attachments.files.length > 0;
  const pageReply = useContext(PageReplyContext);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const drop = useRef(attachments.add);
  drop.current = attachments.add;
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [pickerClosed, setPickerClosed] = useState(false);
  const listId = useId();
  const query = pickerClosed ? null : mentionQuery(text, caret);
  const options = query ? mentionOptions(teammates.map((bot) => ({ botId: bot.id, name: bot.name })), query.query, false) : [];
  const picking = options.length > 0;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      idleFallback.current?.restoreFiles();
      idleFallback.current = null;
    };
  }, []);

  useEffect(() => {
    const chat = inputRef.current?.closest("[data-chat-drop]");
    if (!chat || !attachments.enabled || loadingHistory) return;
    const over = (event: Event) => {
      const { dataTransfer } = event as DragEvent;
      if (dataTransfer?.types.includes("Files")) {
        event.preventDefault();
        dataTransfer.dropEffect = "copy";
      }
    };
    const dropped = (event: Event) => {
      const files = (event as DragEvent).dataTransfer?.files;
      if (!files?.length) return;
      event.preventDefault();
      drop.current(Array.from(files));
    };
    chat.addEventListener("dragover", over);
    chat.addEventListener("drop", dropped);
    return () => {
      chat.removeEventListener("dragover", over);
      chat.removeEventListener("drop", dropped);
    };
  }, [attachments.enabled, loadingHistory]);

  useLayoutEffect(() => {
    if (!pageReply) return;
    pageReply.current = (suggestion, beforeFocus) => {
      const input = inputRef.current;
      if (!input || input.readOnly || input.disabled || input.value !== "" || aui.composer().getState().text !== "") return;
      aui.composer().setText(suggestion);
      voice?.clearVoiceDraft();
      setCaret(suggestion.length);
      setPickerClosed(false);
      setActive(0);
      beforeFocus?.();
      input.focus();
    };
    return () => { pageReply.current = null; };
  }, [aui, pageReply, voice]);

  function pick(index: number) {
    const option = options[index];
    if (!option || option.kind !== "member" || !query) return;
    const next = insertMention(text, query.start, caret, option.member.name);
    aui.composer().setText(next.text);
    setCaret(next.caret);
    setActive(0);
  }

  function refreshQueue(id: string) {
    return queryClient.invalidateQueries({ queryKey: queryKeys.threadMessages(id) });
  }

  async function changeQueued(id: string, action: ChatQueueAction): Promise<boolean> {
    if (!threadId) return false;
    setQueueError(null);
    try {
      await changeChatMessage(threadId, id, action);
      return true;
    } catch {
      setQueueError("Could not update the queued message.");
      return false;
    } finally {
      void refreshQueue(threadId);
    }
  }

  async function stop() {
    const id = aui.threadListItem().getState().remoteId;
    const runId = id && (getActiveRun(id) ?? history.data?.activeRun?.runId);
    if (!id || !runId) return;
    setStopError(null);
    try {
      await stopRun(id, runId);
    } catch {
      setStopError("Could not stop the run. Try again.");
    }
  }

  function restoreDraft(text: string, voiceTurn?: true) {
    if (aui.composer().getState().text === "") {
      aui.composer().setText(text);
      if (voiceTurn) voice?.markVoiceDraft();
    } else setUnconfirmed({ text, files: [] });
  }

  async function sendNormally(text: string, voiceTurn?: true, files: DraftFiles = []) {
    const prepared = preparedChatAttachments(files);
    const artifactIds = prepared.map(({ artifactId }) => artifactId);
    try {
      await steerAway(voiceTurn || artifactIds.length ? {
        role: "user", content: [{ type: "text", text }],
        metadata: { custom: { ...(voiceTurn ? { voice: true } : {}), ...(prepared.length ? { attachments: prepared } : {}) } },
        runConfig: { custom: { ...(voiceTurn ? { voice: true } : {}), ...(artifactIds.length ? { artifactIds } : {}) } },
      } : text);
      attachments.release(files);
    } catch (error) {
      if (error instanceof RunNotAdmittedError) {
        attachments.restore(files, (error.cause as { status?: unknown } | undefined)?.status === 404);
        restoreDraft(text, voiceTurn);
      } else if (error instanceof RunAdmissionUnknownError && mounted.current) setUnconfirmed({ text, files });
      else attachments.release(files);
    }
  }

  // A run can settle between clicking Send and the POST reaching the host. Wait for the local
  // stream to release the composer before using the normal send path.
  useEffect(() => {
    const fallback = idleFallback.current;
    if (!fallback || running) return;
    idleFallback.current = null;
    if (fallback.threadId !== threadId) {
      fallback.restoreFiles();
      return;
    }
    if (waiting) {
      attachments.restore(fallback.files);
      restoreDraft(fallback.text, fallback.voice);
      setSteering(fallback.text);
    }
    else void sendNormally(fallback.text, fallback.voice, fallback.files);
  });

  async function send(text: string, cancelApproval = false) {
    if (submitting.current || idleFallback.current || attachments.blocked) return;
    const id = aui.threadListItem().getState().remoteId;
    const queueOnHost = !cancelApproval && id && (busy || getActiveRun(id) || aui.thread().getState().isRunning);
    const artifactIds = attachments.files.flatMap(({ artifactId }) => artifactId ?? []);
    const messageId = queueOnHost ? crypto.randomUUID() : undefined;
    if (queueOnHost && !EnqueueChatMessageSchema.safeParse({ messageId, text, artifactIds }).success) {
      setQueueError("Enter a message of at most 100,000 characters.");
      return;
    }
    if (aui.composer().getState().text === text) aui.composer().setText("");
    const voiceTurn = voice?.takeVoiceDraft();
    const files = attachments.take();
    setQueueError(null);
    if (!id || !queueOnHost) {
      await sendNormally(text, voiceTurn, files);
      return;
    }
    submitting.current = true;
    try {
      const next = artifactIds.length ? await enqueueChatMessage(id, messageId!, text, voiceTurn, undefined, artifactIds)
        : voiceTurn ? await enqueueChatMessage(id, messageId!, text, voiceTurn) : await enqueueChatMessage(id, messageId!, text);
      if (next === "thread_idle") {
        if (!mounted.current) attachments.restore(files);
        else if (aui.thread().getState().isRunning) idleFallback.current = {
          threadId: id, text, voice: voiceTurn, files, restoreFiles: () => attachments.restore(files),
        };
        else void sendNormally(text, voiceTurn, files);
      } else attachments.release(files);
    } catch (error) {
      if (isRefusedRequest(error)) {
        attachments.restore(files, (error as { status?: unknown }).status === 404);
        restoreDraft(text, voiceTurn);
        setQueueError("Could not queue the message.");
      } else if (mounted.current) {
        setUnconfirmed({ text, files });
      } else attachments.release(files);
    } finally {
      submitting.current = false;
      void refreshQueue(id);
    }
  }

  // Runs before the composer's own submit handler, which a prevented event skips.
  function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (loadingHistory || (!busy && aui.thread().getState().isLoading)) return;
    const text = aui.composer().getState().text;
    if (attachments.blocked || (text.trim() === "" && !attachments.files.length)) return;
    if (waiting) setSteering(text);
    else void send(text);
  }

  // The input ignores Enter while a run is in flight; here it queues the message instead.
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (picking) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setActive((index) => (index + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") { event.preventDefault(); pick(Math.min(active, options.length - 1)); return; }
      if (event.key === "Escape") { event.preventDefault(); setPickerClosed(true); return; }
    }
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || (!busy && !attachments.files.length)) return;
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  }

  return (
    <>
      {unconfirmed !== null ? (
        <UnconfirmedMessage
          text={unconfirmed.text}
          files={unconfirmed.files.map(({ name }) => name)}
          onEdit={() => {
            const current = aui.composer().getState().text;
            aui.composer().setText(current === "" ? unconfirmed.text : `${unconfirmed.text}\n${current}`);
            attachments.restore(unconfirmed.files);
            setUnconfirmed(null);
          }}
          onDismiss={() => { attachments.release(unconfirmed.files); setUnconfirmed(null); }}
        />
      ) : null}
      {queueError && <p role="alert" className="mb-2 text-sm text-muted-foreground">{queueError}</p>}
      {history.data?.contextCompaction?.warning && <p role="status" className="mb-2 text-sm text-muted-foreground">
        {history.data.contextCompaction.warning === "ineffective"
          ? "Automatic context rotation paused because the last two replacements were still near capacity."
          : "Automatic context rotation paused after two failures."}
      </p>}
      <QueuedMessages queue={queued} waiting={waiting}
        canSteer={canSteer && busy && !waiting} mode={busyMessageMode ?? DEFAULT_BUSY_MESSAGE_MODE}
        onAction={changeQueued} />
      {attachments.files.length > 0 && <ul aria-label="Files to send" className="mb-2 flex flex-wrap gap-2">
        {attachments.files.map((file) => <li key={file.id} className="flex max-w-full items-center gap-2 rounded-lg border border-border bg-background px-2 py-1 text-sm">
          {file.preview ? <img src={file.preview} alt="" className="size-9 shrink-0 rounded object-cover" /> : <IconFile size={16} aria-hidden />}
          <span className="min-w-0">
            <span className="block truncate" title={file.name}>{file.name}</span>
            <span className="text-xs text-muted-foreground">{fileSize(file.sizeBytes)}{file.state === "pending"
              ? file.percent === undefined ? " · Uploading…" : ` · ${file.percent}%` : null}</span>
            {file.error && <span className="block text-xs text-destructive">{file.error}</span>}
          </span>
          {file.state === "failed" && <Button type="button" variant="ghost" size="sm" aria-label={`Retry ${file.name}`}
            onClick={() => attachments.retry(file.id)}>Retry</Button>}
          <Button type="button" variant="ghost" size="sm" aria-label={`Remove ${file.name}`}
            onClick={() => attachments.remove(file.id)}>Remove</Button>
        </li>)}
      </ul>}
      {attachments.error && <p role="alert" className="mb-2 break-words text-sm text-destructive">{attachments.error}</p>}
      {attachments.blocked && <p id={`${listId}-files`} role="status" className="mb-2 text-sm text-muted-foreground">{attachments.blocked}</p>}
      <ComposerPrimitive.Root
        onSubmit={onSubmit}
        onPasteCapture={(event) => {
          if (!attachments.enabled || loadingHistory || !event.clipboardData.files.length) return;
          event.preventDefault();
          attachments.add(Array.from(event.clipboardData.files));
        }}
        className="relative flex items-end gap-2 rounded-xl border border-input bg-background py-1.5 pr-1.5 pl-3.5 shadow-xs transition-colors has-[textarea:focus-visible]:border-ring has-[textarea:focus-visible]:ring-3 has-[textarea:focus-visible]:ring-ring/50 dark:bg-input/30"
      >
        {attachments.enabled && <>
          <input ref={fileInput} type="file" hidden multiple aria-label="Choose attachments"
            accept={/\bAndroid\b/i.test(navigator.userAgent) ? undefined : pickerAccept}
            onChange={(event) => {
              attachments.add(Array.from(event.currentTarget.files ?? []));
              event.currentTarget.value = "";
            }} />
          <Button type="button" variant="ghost" size="icon" aria-label="Attach files" disabled={loadingHistory}
            onClick={() => fileInput.current?.click()}><IconPaperclip /></Button>
        </>}
        {picking ? <MentionList id={listId} label="Mention a teammate" options={options} active={active} botsById={botsById} onPick={pick} /> : null}
        <ComposerPrimitive.Input
          ref={inputRef}
          aria-label="Message"
          aria-controls={picking ? listId : undefined}
          // Not while an input method (Vietnamese, Japanese…) is composing a word: a render then writes
          // the store's previous text into the box, which ends the composition and keeps every step
          // of it ("t", "to", "tom", "tóm"). The caret is read once the word is committed.
          onChange={(event) => { if ((event.nativeEvent as { isComposing?: boolean }).isComposing) return; if (!event.target.value) voice?.clearVoiceDraft(); setCaret(event.target.selectionStart); setPickerClosed(false); setActive(0); }}
          onCompositionEnd={(event) => setCaret(event.currentTarget.selectionStart)}
          onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
          placeholder={waiting ? "Answer the approval above, or type a new message..." : busy ? "Queue a follow-up..." : "Type a message..."}
          readOnly={loadingHistory}
          minRows={1}
          maxRows={8}
          submitMode={loadingHistory ? "none" : "enter"}
          onKeyDown={onKeyDown}
          className="max-h-60 min-w-0 grow resize-none bg-transparent py-2 text-sm outline-none placeholder:text-muted-foreground"
        />
        {threadId && history.data?.contextCompaction && <ContextMenu key={threadId} threadId={threadId}
          context={history.data.contextCompaction} busy={busy || waiting} />}
        {voice && <DictationControl voice={voice} disabled={loadingHistory} />}
        {/* One button: Stop while a reply runs and nothing is typed; typing turns it back into Send (queued). */}
        {busy && !hasDraft
          ? <Button key="stop" aria-label="Stop generating" size="icon" onClick={() => void stop()}>
            <IconPlayerStopFilled className="fill-current" />
          </Button>
          : <Button key="send" type="submit" aria-label={busy ? "Queue message" : "Send message"} size="icon"
            disabled={(!busy && loading) || Boolean(attachments.blocked)}>
            <IconArrowUp />
          </Button>}
      </ComposerPrimitive.Root>
      {stopError ? <p role="alert" className="px-4 pt-1 text-xs font-medium">{stopError}</p> : null}
      <UnconfirmedLeaveGuard active={unconfirmed !== null} threadId={threadId} />
      <SteerAwayDialog
        open={steering !== null}
        onConfirm={() => {
          if (steering === null) return;
          setSteering(null);
          void send(steering, true);
        }}
        onClose={() => setSteering(null)}
      />
    </>
  );
}
