import { ToolRenderBoundary } from "./tool-boundary";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { MessagePrimitive, ThreadPrimitive, useAui, useAuiState, type ThreadMessage } from "@assistant-ui/react";
import { useAgUiInterrupts } from "@assistant-ui/react-ag-ui";
import { useQueryClient } from "@tanstack/react-query";
import { IconBadgeCc, IconMicrophone, IconMicrophoneOff, IconPhone, IconPhoneOff, IconX } from "@tabler/icons-react";
import { A2UI_PART_NAME, stepLabel, STEP_LABEL_TOOLS, storedCallTarget } from "@ownbot/contracts";
import { avatarMotion, queryKeys } from "@ownbot/client-core";
import type { Bot } from "../../lib/bots/types";
import { getActiveRun, subscribeActiveRuns } from "../../lib/chat/active-run";
import { enqueueChatMessage } from "../../lib/chat/chat-queue";
import { useRunError } from "../../lib/chat/run-errors";
import { threadActivityParts } from "../../lib/chat/thread-activity";
import { useChatHistory } from "../../lib/threads/queries";
import { useApprovalInboxQuery } from "../../lib/governance/queries";
import { createVoiceCall, type BrowserCall } from "../../lib/voice/call";
import { useVoiceStatus } from "../../lib/voice/queries";
import { useVoiceWorkspace } from "../../lib/voice/workspace";
import { useMediaQuery } from "../../hooks/use-media-query";
import WaitingForYou from "../approvals/waiting";
import { Avatar } from "../bots/bot-avatar";
import { Button } from "../ui/button";
import { IconButton } from "../ui/icon-button";
import { toolRenderers } from "./tool-card";

const status = {
  connecting: "Connecting", listening: "Listening", transcribing: "Transcribing",
  thinking: "Thinking", speaking: "Speaking", waiting: "Waiting for you", ended: "Call ended",
} as const;

function messageText(message: ThreadMessage) {
  return message.content.map((part) => part.type === "text" ? part.text : "").join("\n");
}

function PendingToolCards({ liveIds }: { liveIds: ReadonlySet<string> }) {
  const message = useAuiState((state) => state.message);
  const interrupts = useAgUiInterrupts();
  if (message.role !== "assistant") return null;
  const open = new Set(interrupts.flatMap(({ id }) => liveIds.has(id) ? [] : [id]));
  return message.content.map((part, index) => part.type === "tool-call" &&
    (part.approval && open.has(part.approval.id) || part.messages?.some((child) => child.status?.type === "requires-action"))
    ? <ToolRenderBoundary key={part.toolCallId} name="Tool"><MessagePrimitive.PartByIndex index={index} components={{ tools: toolRenderers }} /></ToolRenderBoundary> : null);
}

function CallAvatar({ bot, call, phase }: { bot: Bot; call: BrowserCall; phase: keyof typeof status }) {
  const levelElement = useRef<HTMLDivElement>(null);
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  useEffect(() => {
    if (reduced || phase === "ended") return;
    let smoothed = 0;
    let frame: number;
    const animate = () => {
      smoothed += (Math.min(1, call.level() * 5) - smoothed) * 0.16;
      levelElement.current?.style.setProperty("--voice-level", String(smoothed));
      frame = requestAnimationFrame(animate);
    };
    frame = requestAnimationFrame(animate);
    return () => {
      cancelAnimationFrame(frame);
      levelElement.current?.style.removeProperty("--voice-level");
    };
  }, [call, phase, reduced]);
  return <div ref={levelElement} className="relative isolate grid shrink-0 place-items-center [--voice-level:0]" aria-hidden="true">
    <div className="absolute inset-3 -z-10 rounded-full bg-primary/12 blur-3xl motion-safe:scale-[calc(1_+_var(--voice-level)_*_0.3)] dark:bg-primary/18" />
    <div className="motion-safe:scale-[calc(1_+_var(--voice-level)_*_0.09)]">
      <Avatar bot={bot} size="xl" className="size-40 sm:size-56"
        motion={avatarMotion({
          waiting: phase === "waiting",
          run: phase === "speaking" || phase === "thinking" ? { hasParts: phase === "speaking" } : undefined,
        })} />
    </div>
  </div>;
}

type Turn = { id: string; queued: boolean; priorError: ReturnType<typeof useRunError> };

function repliesAfter(messages: readonly ThreadMessage[], anchor: number) {
  const reply: Parameters<BrowserCall["reply"]>[0]["messages"] = [];
  for (const message of messages.slice(anchor + 1)) {
    if (message.role === "user" && !message.metadata.custom.botMessage) break;
    if (message.role !== "assistant") continue;
    reply.push({ id: message.id, text: messageText(message), complete: message.status.type === "complete",
      visual: message.content.some((part) => part.type === "data" && part.name === A2UI_PART_NAME || part.type === "image") });
  }
  return reply;
}

function CallDialog({ bot, call, turn, dismiss }: {
  bot: Bot;
  call: BrowserCall;
  turn: React.RefObject<Turn | null>;
  dismiss: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const state = useSyncExternalStore(call.subscribe, call.snapshot);
  const threadKey = useAuiState((value) => value.threadListItem.id);
  const threadId = useAuiState((value) => value.threadListItem.remoteId);
  const messages = useAuiState((value) => value.thread.messages);
  const running = useAuiState((value) => value.thread.isRunning);
  const activeRun = useSyncExternalStore(subscribeActiveRuns, () => threadId ? getActiveRun(threadId) : undefined);
  const interrupts = useAgUiInterrupts();
  const { data: inbox } = useApprovalInboxQuery();
  const liveIds = new Set(inbox?.filter((item) => item.threadId === threadId && item.live).map(({ interruptId }) => interruptId));
  const liveInput = liveIds.size > 0;
  const activity = threadActivityParts(messages, running, liveInput);
  const awaiting = interrupts.length > 0 || activity.waiting;
  const runError = useRunError(threadKey);
  const { data: history } = useChatHistory(threadId, true);
  const { data: voice } = useVoiceStatus(state.phase === "thinking");
  const busy = running || !!activeRun || !!history?.activeRun;
  const ended = state.phase === "ended";
  const turnError = runError && (turn.current && runError !== turn.current.priorError);
  const sent = turn.current;
  const anchor = sent ? messages.findIndex((message) => message.id === sent.id ||
    message.metadata.custom.voiceCallTurn === sent.id) : -1;

  useEffect(() => {
    const popup = dialog.current!;
    popup.showModal();
    return () => popup.close();
  }, []);

  useEffect(() => {
    const offline = () => call.failure("The connection was lost. Reconnect and start a new call.", true);
    window.addEventListener("offline", offline);
    window.addEventListener("pagehide", call.end);
    return () => {
      window.removeEventListener("offline", offline);
      window.removeEventListener("pagehide", call.end);
    };
  }, [call]);

  useEffect(() => {
    if (ended || state.phase === "connecting") return;
    const fromTail = [...messages].reverse().findIndex((message) => message.role === "user" && !message.metadata.custom.botMessage);
    const latestUser = fromTail < 0 ? -1 : messages.length - 1 - fromTail;
    if (awaiting) {
      call.wait(repliesAfter(messages, Math.max(anchor, latestUser)));
      return;
    }
    if (state.phase === "waiting") {
      call.answered();
      return;
    }
    if (state.phase !== "speaking" && state.phase !== "thinking") return;
    if (turnError) {
      call.failure(runError?.kind === "network" ? "The connection was lost. Check your chat before trying again."
        : "The bot’s run failed. Open the chat for details, or try speaking again.");
      turn.current = null;
      return;
    }
    if (sent && anchor < 0) return;
    if (sent && anchor >= 0) sent.id = messages[anchor]!.id;
    if (anchor < 0 && !state.resumed) return;
    const reply = repliesAfter(messages, anchor < 0 ? latestUser : anchor);
    if (!reply.length && !(state.resumed && !busy)) return;
    call.reply({ messages: reply, finished: !busy && (state.resumed || reply.some((message) => message.complete)) });
  }, [call, awaiting, busy, ended, turnError, messages, runError, state.phase, state.resumed, turn, sent, anchor]);

  let detail = "";
  if (state.phase === "thinking") {
    if (voice?.workerReady === false) detail = "No worker is online. Your message will run when one connects.";
    else if (sent?.queued && anchor < 0) detail = "Your follow-up will run after the current turn.";
    const tool = activity.active;
    if (!detail && tool) {
      const target = storedCallTarget({ name: tool.toolName, arguments: tool.argsText });
      detail = STEP_LABEL_TOOLS.has(target.name)
        ? stepLabel(target.name, target.name === tool.toolName ? tool.args : tool.args.arguments)
        : "Running " + target.name.replaceAll("_", " ") + "…";
    }
  }

  return <dialog ref={dialog} aria-labelledby="voice-call-title"
    onCancel={(event) => { event.preventDefault(); dismiss(); }}
    className="fixed inset-0 m-0 h-dvh max-h-none w-screen max-w-none overflow-y-auto bg-background text-foreground backdrop:bg-background">
    <div className="mx-auto flex min-h-full w-full max-w-4xl flex-col px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-[max(1.25rem,env(safe-area-inset-top))] sm:px-8">
      <header className="flex items-center justify-between gap-3">
        <h2 id="voice-call-title" className="min-w-0 truncate text-sm font-medium">{bot.name}</h2>
        <Button type="button" size="icon" variant="ghost" aria-label="Close voice call" onClick={dismiss} autoFocus><IconX /></Button>
      </header>

      <main className="flex flex-1 flex-col items-center justify-center gap-4 py-5 text-center sm:gap-6 sm:py-9">
        <CallAvatar bot={bot} call={call} phase={state.phase} />
        <div className="min-h-14">
          <p role="status" aria-live="polite" className="text-xl font-medium tracking-tight">
            {state.muted && state.phase === "listening" ? "Muted" : status[state.phase]}
          </p>
          {detail && <p aria-live="polite" className="mt-1 max-w-sm text-sm text-muted-foreground">{detail}</p>}
          {state.issue && <p role="alert" className="mt-2 max-w-sm text-sm text-muted-foreground">{state.issue}</p>}
        </div>
        {state.phase === "waiting" && <div className="w-full max-w-2xl space-y-2 rounded-2xl border border-border bg-card p-3 text-left shadow-sm">
          <p className="px-1 py-1 text-sm">Answer on screen to continue.</p>
          {threadId && liveInput && <WaitingForYou liveThreadId={threadId} botName={() => bot.name} />}
          {interrupts.length > 0 && <ThreadPrimitive.Messages>{() => <PendingToolCards liveIds={liveIds} />}</ThreadPrimitive.Messages>}
        </div>}
        {state.captions && !ended && <div aria-label="Captions" className="grid w-full max-w-lg gap-1 break-words text-sm sm:text-base">
          {state.heard && <p className="line-clamp-3 text-muted-foreground">{state.heard}</p>}
          {state.spoken && <p className="line-clamp-4 font-medium">{state.spoken}</p>}
        </div>}
      </main>

      <footer className="mx-auto flex flex-wrap items-center justify-center gap-3 pt-2 sm:gap-4">
        {ended ? <Button type="button" variant="outline" onClick={dismiss}>Back to chat</Button> : <>
          <Button type="button" variant={state.muted ? "default" : "outline"} size="icon"
            aria-label={state.muted ? "Unmute microphone" : "Mute microphone"} aria-pressed={state.muted}
            onClick={call.mute} className="size-14 rounded-full">
            {state.muted ? <IconMicrophoneOff /> : <IconMicrophone />}
          </Button>
          <Button type="button" variant={state.captions ? "secondary" : "outline"} size="icon"
            aria-label="Captions" aria-pressed={state.captions} onClick={call.captions} className="size-14 rounded-full"><IconBadgeCc /></Button>
          <Button type="button" variant="destructive" size="icon" aria-label="End call" onClick={dismiss} className="size-14 rounded-full"><IconPhoneOff /></Button>
        </>}
      </footer>
    </div>
  </dialog>;
}

export default function VoiceCall({ bot, enabled }: { bot: Bot; enabled: boolean }) {
  const aui = useAui();
  const workspace = useVoiceWorkspace();
  const queryClient = useQueryClient();
  const threadKey = useAuiState((state) => state.threadListItem.id);
  const runError = useRunError(threadKey);
  const lastError = useRef(runError);
  lastError.current = runError;
  const [call, setCall] = useState<BrowserCall | null>(null);
  const current = useRef<BrowserCall | null>(null);
  const turn = useRef<Turn | null>(null);
  const focused = useRef<HTMLElement | null>(null);
  const live = useRef(aui);
  live.current = aui;

  useLayoutEffect(() => () => { current.current?.end(); }, [threadKey]);
  useEffect(() => {
    if (!enabled) { current.current?.end(); current.current = null; setCall(null); }
  }, [enabled]);

  function dismiss() {
    current.current?.end();
    current.current = null;
    setCall(null);
    requestAnimationFrame(() => focused.current?.focus());
  }

  function open() {
    if (!workspace || current.current) return;
    focused.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    workspace.threads.get(threadKey)?.pause();
    workspace.inCall = true;
    turn.current = null;
    const threadId = () => live.current.threadListItem().getState().remoteId;
    const next = createVoiceCall({
      botId: bot.id, threadId,
      onClosed() { workspace.inCall = false; },
      async send(text, signal) {
        const chat = live.current.thread();
        const id = threadId();
        const messageId = crypto.randomUUID();
        const existing = id ? queryClient.getQueryData<{ activeRun?: unknown }>(queryKeys.threadMessages(id))?.activeRun : undefined;
        if (id && (chat.getState().isRunning || getActiveRun(id) || existing)) {
          turn.current = { id: messageId, queued: true, priorError: lastError.current };
          if (await enqueueChatMessage(id, messageId, text, true, signal) === "accepted") {
            void queryClient.invalidateQueries({ queryKey: queryKeys.threadMessages(id) });
            return;
          }
          if (chat.getState().isRunning) await waitForRunEnd(live.current, signal);
        }
        signal.throwIfAborted();
        if (chat.getState().isRunning) throw new Error("The chat is busy.");
        turn.current = { id: messageId, queued: false, priorError: lastError.current };
        chat.append({
          role: "user", content: [{ type: "text", text }],
          metadata: { custom: { voiceCallTurn: messageId, voice: true } }, runConfig: { custom: { voice: true } },
        });
        const appended = chat.getState().messages.find((message) => message.metadata.custom.voiceCallTurn === messageId);
        if (appended) turn.current.id = appended.id;
      },
    });
    current.current = next;
    setCall(next);
    void next.start();
  }

  return enabled && <>
    <IconButton label="Start voice call" icon={<IconPhone />} onClick={open} />
    {call && <CallDialog bot={bot} call={call} turn={turn} dismiss={dismiss} />}
  </>;
}

async function waitForRunEnd(aui: ReturnType<typeof useAui>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const unsubscribe = aui.on("thread.runEnd", done);
    function done() {
      cleanup();
      resolve();
    }
    function abort() {
      cleanup();
      reject(signal.reason);
    }
    function cleanup() {
      unsubscribe();
      signal.removeEventListener("abort", abort);
    }
    signal.addEventListener("abort", abort, { once: true });
    if (!aui.thread().getState().isRunning) done();
  });
}
