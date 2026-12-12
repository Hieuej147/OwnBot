import { useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent, type KeyboardEvent } from "react";
import { ComposerPrimitive, useAui, useAuiState } from "@assistant-ui/react";
import { useAgUiInterrupts, useAgUiSteerAway } from "@assistant-ui/react-ag-ui";
import { IconArrowUp, IconPlayerStopFilled } from "@tabler/icons-react";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { getActiveRun, subscribeActiveRuns } from "../../lib/chat/active-run";
import { useQueryClient } from "@tanstack/react-query";
import { DEFAULT_BUSY_MESSAGE_MODE, EditChatMessageSchema } from "@ownbot/contracts";
import { queryKeys } from "@ownbot/client-core";
import { changeChatMessage, enqueueChatMessage, isRefusedRequest, type ChatQueueAction } from "../../lib/chat/chat-queue";
import { useChatHistory } from "../../lib/threads/queries";
import { RunAdmissionUnknownError, RunNotAdmittedError } from "../../lib/chat/run-admission";
import { stopRun } from "../../lib/chat/stop-run";
import { QueuedMessages, UnconfirmedLeaveGuard, UnconfirmedMessage } from "./queued-messages";
import { useBotList } from "../../lib/bots/queries";
import { useChatBotId } from "../../lib/chat/chat-bot";
import { insertMention, mentionOptions, mentionQuery } from "../../lib/mentions/mentions";
import MentionList from "../mentions/mention-list";
import ContextMenu from "./context-menu";
import DictationControl from "./dictation-control";
import { useChatVoice } from "../../lib/voice/workspace";
import { PageReplyContext } from "./page-reply";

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
export default function Composer({ opening, canSteer, busyMessageMode }: { opening: boolean; canSteer: boolean; busyMessageMode?: "queue" | "steer" | null }) {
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
  const [unconfirmed, setUnconfirmed] = useState<string | null>(null);
  const submitting = useRef(false);
  const idleFallback = useRef<{ threadId: string; text: string; voice: true | undefined } | null>(null);
  // Private chat mentions identify peers in the text. Contacting a peer requires a bot tool call.
  const botId = useChatBotId();
  const teammates = (useBotList().data ?? []).filter((bot) => bot.id !== botId && bot.runtime.kind === "cli");
  const botsById = new Map(teammates.map((bot) => [bot.id, bot]));
  const text = useAuiState((state) => state.composer.text);
  const pageReply = useContext(PageReplyContext);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [pickerClosed, setPickerClosed] = useState(false);
  const listId = useId();
  const query = pickerClosed ? null : mentionQuery(text, caret);
  const options = query ? mentionOptions(teammates.map((bot) => ({ botId: bot.id, name: bot.name })), query.query, false) : [];
  const picking = options.length > 0;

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
    } else setUnconfirmed(text);
  }

  async function sendNormally(text: string, voiceTurn?: true) {
    try {
      await steerAway(voiceTurn ? {
        role: "user", content: [{ type: "text", text }], metadata: { custom: { voice: true } }, runConfig: { custom: { voice: true } },
      } : text);
    } catch (error) {
      if (error instanceof RunNotAdmittedError) restoreDraft(text, voiceTurn);
      else if (error instanceof RunAdmissionUnknownError) setUnconfirmed(text);
    }
  }

  // A run can settle between clicking Send and the POST reaching the host. Wait for the local
  // stream to release the composer before using the normal send path.
  useEffect(() => {
    const fallback = idleFallback.current;
    if (!fallback || running) return;
    idleFallback.current = null;
    if (fallback.threadId !== threadId) return;
    if (waiting) {
      if (fallback.voice) voice?.markVoiceDraft();
      setSteering(fallback.text);
    }
    else void sendNormally(fallback.text, fallback.voice);
  });

  async function send(text: string, cancelApproval = false) {
    if (submitting.current || idleFallback.current) return;
    const id = aui.threadListItem().getState().remoteId;
    const queueOnHost = !cancelApproval && id && (busy || getActiveRun(id) || aui.thread().getState().isRunning);
    if (queueOnHost && !EditChatMessageSchema.safeParse({ text }).success) {
      setQueueError("Enter a message of at most 100,000 characters.");
      return;
    }
    if (aui.composer().getState().text === text) aui.composer().setText("");
    const voiceTurn = voice?.takeVoiceDraft();
    setQueueError(null);
    if (!id || !queueOnHost) {
      await sendNormally(text, voiceTurn);
      return;
    }
    submitting.current = true;
    try {
      const next = voiceTurn ? await enqueueChatMessage(id, crypto.randomUUID(), text, voiceTurn) : await enqueueChatMessage(id, crypto.randomUUID(), text);
      if (next === "thread_idle") {
        if (aui.thread().getState().isRunning) idleFallback.current = { threadId: id, text, voice: voiceTurn };
        else void sendNormally(text, voiceTurn);
      }
    } catch (error) {
      if (isRefusedRequest(error)) {
        restoreDraft(text, voiceTurn);
        setQueueError("Could not queue the message.");
      } else {
        setUnconfirmed(text);
      }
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
    if (text.trim() === "") return;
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
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || !busy) return;
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  }

  return (
    <>
      {unconfirmed !== null ? (
        <UnconfirmedMessage
          text={unconfirmed}
          onEdit={() => {
            const current = aui.composer().getState().text;
            aui.composer().setText(current === "" ? unconfirmed : `${unconfirmed}\n${current}`);
            setUnconfirmed(null);
          }}
          onDismiss={() => setUnconfirmed(null)}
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
      <ComposerPrimitive.Root
        onSubmit={onSubmit}
        className="relative flex items-end gap-2 rounded-xl border border-input bg-background py-1.5 pr-1.5 pl-3.5 shadow-xs transition-colors has-[textarea:focus-visible]:border-ring has-[textarea:focus-visible]:ring-3 has-[textarea:focus-visible]:ring-ring/50 dark:bg-input/30"
      >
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
        {busy && <>
          <Button type="submit" variant="outline" aria-label="Queue message" size="icon">
            <IconArrowUp />
          </Button>
          <Button aria-label="Stop generating" size="icon" onClick={() => void stop()}>
            <IconPlayerStopFilled className="fill-current" />
          </Button>
        </>}
        {!busy && <>
          <Button type="submit" aria-label="Send message" size="icon" disabled={loading}>
            <IconArrowUp />
          </Button>
        </>}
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
