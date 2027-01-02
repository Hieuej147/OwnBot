// Trace boundary integration and result layout adapted from OpenBot (MIT, Copyright (c) 2026 CopilotKit).
import { isUserComputerScreenAction, USER_COMPUTER_WINDOWS_TOOL, USER_COMPUTER_UI_TREE_TOOL, UserComputerUiNodesSchema, UserComputerWindowsSchema, A2UI_PART_NAME, ASK_UI_TOOL, ASK_USER_TOOL, CLAUDE_TODO_TOOL, isRichUiTool, USER_COMPUTER_COMMAND_TOOL, USER_COMPUTER_FILE_TOOLS, USER_COMPUTER_TOOLS, redactCliOutput } from "@ownbot/contracts";
import { A2uiSurfacePart } from "./a2ui-surface";
import { isPlacedVisual, VisualTextPartIndex } from "./placed-visual";
import { createContext, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { MessageByIndexProvider } from "@assistant-ui/core/react";
import {
  MessagePartPrimitive,
  MessagePrimitive,
  TextMessagePartProvider,
  useAui,
  useAuiState,
  type TextMessagePartComponent,
  type ThreadAssistantMessagePart,
  type ThreadMessage,
  type ToolCallMessagePartComponent,
  type ToolCallMessagePartProps,
} from "@assistant-ui/react";
import { type AgUiInterrupt, type AgUiResumeEntry, useAgUiInterrupts, useAgUiSubmitInterruptResponses } from "@assistant-ui/react-ag-ui";
import { IconShieldQuestion } from "@tabler/icons-react";
import { allowToolForBot } from "../../api/policy-rules";
import { type BatchOutcome, approvalBatch, asksFromSubagent, isAgentApproval, isHandOff } from "../../lib/chat/approval-batch";
import { Button } from "../ui/button";
import { InterruptOriginSchema, PROVIDER_ACTIVITY_TOOL, SECRET_REQUEST_TOOL, type SandboxCommandActivity, SandboxCommandActivitySchema, storedCallTarget } from "@ownbot/contracts";
import { ACTIVITY_PART_NAME, PLAN_PART_NAME, approvalDetails, browserStepDetails, forDisplay, groupBrowserSteps, readTaskCreateResult, readToolApp, toolLineContent, toolLineOutcome } from "@ownbot/client-core";
import { ChatTaskCard } from "../tasks/chat-task-card";
import { PlanPart } from "./plan-card";
import { ApprovalDetails, FullApprovalArguments } from "../approvals/approval-details";
import { alwaysAllow, alwaysAllowRule, hostOf, secretRequestSummary, storedToolError, toolCardState, toolResultText } from "../../lib/chat/tool-card";
import { useNow } from "../../hooks/use-now";
import { liveToolError } from "../../lib/chat/live-tool-errors";
import { useChatBotId } from "../../lib/chat/chat-bot";
import { ToolAppCatalog } from "../../lib/chat/tool-app-catalog";
import { threadActivityParts } from "../../lib/chat/thread-activity";
import MarkdownText from "./markdown-text";
import { Reasoning } from "./reasoning";
import { ToolLine } from "./tool-line";
import { Arriving, createFirstPaintDelays } from "./arriving";
import { BrowserActivity } from "./browser-activity";
import { ToolRenderBoundary } from "./tool-boundary";
import { CodeBlockCopyButton } from "../ui/code-block";
import { SkillPackageDetails } from "../skills/skill-package-details";

/** Where react-ag-ui keeps its fields on a message: metadata.custom[AG_UI_METADATA_NAMESPACE]. */
const AG_UI_NAMESPACE = "agui";

const FAILURE_MESSAGES = {
  not_sent: "Your answer was not sent. Try again.",
  not_saved: "Always allow was not saved, and nothing was approved. Try again.",
  saved_not_sent: "Always allow was saved, but this call was not approved. Approve it to run it now.",
} as const;

/**
 * The thread a subagent's messages belong to. assistant-ui renders those messages in a readonly
 * thread (MessagePartPrimitive.Messages) where a card's own respondToApproval does nothing
 * (ReadonlyThreadRuntimeCore.respondToToolApproval is empty) and react-ag-ui's hooks see no run,
 * so the outermost card, in the real thread, hands down what answering needs. Null outside.
 */
interface ParentThread {
  interrupts: readonly AgUiInterrupt[];
  submit: (entries: readonly AgUiResumeEntry[]) => Promise<void>;
  running: boolean;
}

const ParentThreadContext = createContext<ParentThread | null>(null);

type Step = Extract<ThreadAssistantMessagePart, { type: "tool-call" }>;

// A Claude TodoWrite list is shown as the plan card, so its step is not listed again.
const supersededStep = (part: Pick<Step, "toolName" | "artifact" | "args">, error: string | undefined) =>
  part.toolName === PROVIDER_ACTIVITY_TOOL && part.args.tool === CLAUDE_TODO_TOOL ||
  part.toolName === PROVIDER_ACTIVITY_TOOL && (storedToolError(part.artifact) ?? error) === "provider_permission_requested";

type PartRef = {
  messageId: string;
  messageIndex: number;
  index: number;
  part: ThreadAssistantMessagePart;
  running: boolean;
};
type BrowserGroup = { item: PartRef; details: NonNullable<ReturnType<typeof browserStepDetails>> }[];
type MessageLayout = { parts: PartRef[]; finalAnswer: boolean };
/** What one assistant message shows: its parts, the browser steps its rows fold in, their entrance delays. */
type MessageParts = MessageLayout & { groups: ReadonlyMap<PartRef, BrowserGroup>; delays: ReadonlyMap<string, number> };

function sameRefs(a: readonly PartRef[], b: readonly PartRef[]) {
  return a.length === b.length && a.every((ref, index) => {
    const other = b[index]!;
    return ref.part === other.part && ref.index === other.index && ref.messageIndex === other.messageIndex &&
      ref.messageId === other.messageId && ref.running === other.running;
  });
}

/** A browser step's details follow from its part, so equal parts show the same entry. */
function sameParts(a: MessageParts, b: MessageParts) {
  return a.finalAnswer === b.finalAnswer && sameRefs(a.parts, b.parts) && a.parts.every((ref, index) => {
    const other = b.parts[index]!;
    const group = a.groups.get(ref);
    const otherGroup = b.groups.get(other);
    return (group === otherGroup || (!!group && !!otherGroup && sameRefs(group.map(({ item }) => item), otherGroup.map(({ item }) => item)))) &&
      a.delays.get(rowKey(ref)) === b.delays.get(rowKey(other));
  });
}

/**
 * The transcript's layout, one entry per message. A row reads only its own entry, which keeps its
 * identity while it shows the same parts: a streamed token redraws only the message it lands in.
 */
function createTranscriptParts() {
  let entries = new Map<string, MessageParts>();
  const listeners = new Set<() => void>();
  return {
    get: (id: string) => entries.get(id),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /** Called while the provider renders, so rows drawn in the same pass read the new layout. */
    update(next: Map<string, MessageParts>) {
      for (const [id, entry] of next) {
        const previous = entries.get(id);
        if (previous && sameParts(previous, entry)) next.set(id, previous);
      }
      entries = next;
    },
    notify() {
      for (const listener of listeners) listener();
    },
  };
}
type TranscriptParts = ReturnType<typeof createTranscriptParts>;
const TranscriptPartsContext = createContext<TranscriptParts | null>(null);
const noSubscription = () => () => {};

/** This message's entry in the transcript layout, or undefined outside one. */
function useMessageParts(): MessageParts | undefined {
  const transcript = useContext(TranscriptPartsContext);
  const id = useAuiState((state) => state.message.id);
  return useSyncExternalStore(transcript?.subscribe ?? noSubscription, () => transcript?.get(id));
}

function visibleParts(message: ThreadMessage, messageIndex: number, threadId: string | undefined, omitPart?: number) {
  if (message.role !== "assistant") return [];
  return message.content.flatMap((part, index): PartRef[] => {
    if (index === omitPart || part.type === "text" && !part.text.trim() || part.type === "data" && part.name === ACTIVITY_PART_NAME ||
      part.type === "tool-call" && supersededStep(part, liveToolError(threadId, part.toolCallId))) return [];
    return [{ messageId: message.id, messageIndex, index, part, running: message.status.type === "running" }];
  });
}

function browserDetails({ part }: PartRef, threadId: string | undefined) {
  return part.type === "tool-call" && !part.messages?.length && !part.mcp?.app
    ? browserStepDetails(part, liveToolError(threadId, part.toolCallId)) : undefined;
}

function rowKey({ messageId, index, part }: PartRef) {
  return `${messageId}:${part.type === "tool-call" ? part.toolCallId : index}`;
}

export function TranscriptPartsProvider({ waitingApproval, children }: { waitingApproval?: boolean | undefined; children: ReactNode }) {
  const messages = useAuiState((state) => state.thread.messages);
  const running = useAuiState((state) => state.thread.isRunning);
  const threadId = useAuiState((state) => state.threadListItem.remoteId);
  const { waiting } = threadActivityParts(messages, running, waitingApproval);
  const layouts = new Map<string, MessageLayout>();
  const browserGroups = new Map<PartRef, BrowserGroup>();
  const foldedParts = new Set<PartRef>();
  let turn: PartRef[] = [];
  let finalAnswer: MessageLayout | undefined;
  function finishTurn(active: boolean) {
    if (finalAnswer && !active) finalAnswer.finalAnswer = true;
    for (const row of groupBrowserSteps(turn, (part) => browserDetails(part, threadId))) {
      if (row.kind !== "browser" || row.steps.length < 2) continue;
      browserGroups.set(row.steps[0]!.item, row.steps);
      for (const { item } of row.steps.slice(1)) foldedParts.add(item);
    }
    turn = [];
    finalAnswer = undefined;
  }

  for (const [index, message] of messages.entries()) {
    if (message.role === "user") finishTurn(false);
    if (message.role !== "assistant") continue;
    const parts = visibleParts(message, index, threadId);
    const layout = { parts, finalAnswer: false };
    layouts.set(message.id, layout);
    for (const item of parts) {
      if (item.part.type === "text") finalAnswer = layout;
      if (item.part.type === "tool-call") finalAnswer = undefined;
      turn.push(item);
    }
  }
  finishTurn(running || waiting);
  for (const layout of layouts.values()) layout.parts = layout.parts.filter((item) => !foldedParts.has(item));
  const arrivals = useMemo(() => createFirstPaintDelays(), [threadId]);
  const hasMessages = messages.length > 0;
  useEffect(() => { if (hasMessages) arrivals.settle(); }, [arrivals, hasMessages]);
  const ids = [...layouts.values()].flatMap(({ parts }) => parts.filter(({ part }) => part.type !== "text").map(rowKey));
  const delays = new Map(ids.map((id, index) => [id, arrivals.delayFor(id, index, ids.length)]));
  const transcript = useState(createTranscriptParts)[0];
  transcript.update(new Map([...layouts].map(([id, { parts, finalAnswer }]) => [id, {
    parts, finalAnswer,
    groups: new Map(parts.flatMap((item) => { const group = browserGroups.get(item); return group ? [[item, group] as const] : []; })),
    delays: new Map(parts.map((item) => [rowKey(item), delays.get(rowKey(item)) ?? 0])),
  }])));
  useLayoutEffect(() => transcript.notify());
  return <TranscriptPartsContext.Provider value={transcript}>{children}</TranscriptPartsContext.Provider>;
}

export function useMessageActions(): boolean {
  const layout = useMessageParts();
  const role = useAuiState((state) => state.message.role);
  return role !== "assistant" || (layout?.finalAnswer ?? true);
}

export function useHiddenAssistantMessage(): boolean {
  return useMessageParts()?.parts.length === 0;
}

/** The run's open interrupts and whether it runs, as the real thread sees them. */
function useRunState(): Omit<ParentThread, "submit"> {
  const parent = useContext(ParentThreadContext);
  const interrupts = useAgUiInterrupts();
  const running = useAuiState((state) => state.thread.isRunning);
  return parent ?? { interrupts, running };
}

/**
 * How a card answers its approval. Outside a subagent, and while no open interrupt was asked from
 * one, the card uses the part's respondToApproval. Otherwise it answers through the batch
 * (lib/approval-batch): react-ag-ui's public submitInterruptResponses, once every open interrupt
 * has an answer.
 */
function useApprovalAnswer(part: ToolCallMessagePartProps) {
  const parent = useContext(ParentThreadContext);
  const submit = useAgUiSubmitInterruptResponses();
  const { interrupts, running } = useRunState();
  const viaBatch = parent !== null || interrupts.some(asksFromSubagent);
  const interrupt = interrupts.find((entry) => entry.id === part.approval?.id);
  const answer = async (approved: boolean): Promise<BatchOutcome> => {
    if (!viaBatch) {
      await part.respondToApproval({ approved });
      return "sent";
    }
    return approvalBatch.answer({ open: interrupts, interruptId: part.approval!.id, approved, submit: parent?.submit ?? submit });
  };
  const handOff = interrupt !== undefined && isHandOff(interrupt);
  return { answer, running, handOff, remoteApproval: interrupt !== undefined && isAgentApproval(interrupt) };
}

/**
 * Approve / Always allow / Reject of a call waiting for approval. Always allow first saves an allow
 * rule for this tool on this bot, then approves this call; an external agent's own approval does
 * not offer it (an OwnBot rule would not stop the agent asking). A failed send leaves every button
 * enabled to try again; an answer waiting for the run's other approvals says so.
 */
function ApprovalActions({ part }: { part: ToolCallMessagePartProps }) {
  const botId = useChatBotId();
  const { answer: respond, running, handOff, remoteApproval } = useApprovalAnswer(part);
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<keyof typeof FAILURE_MESSAGES | null>(null);
  const [noted, setNoted] = useState(() => (part.approval ? approvalBatch.noted(part.approval.id) !== undefined : false));
  const noteId = useId();
  const rule = alwaysAllowRule({ name: part.toolName, arguments: part.argsText }, { handOff, remoteApproval });
  const details = handOff || remoteApproval ? [] : approvalDetails({ name: part.toolName, arguments: part.argsText });
  const fetchHost = rule?.host;
  const savedKey = rule?.tool === SECRET_REQUEST_TOOL;

  async function answer(approved: boolean) {
    setSending(true);
    setFailure(null);
    try {
      setNoted((await respond(approved)) === "waiting");
    } catch {
      setFailure("not_sent");
    } finally {
      setSending(false);
    }
  }

  async function answerAlwaysAllow() {
    if (!rule) return;
    setSending(true);
    setFailure(null);
    const outcome = await alwaysAllow({
      saveRule: () => allowToolForBot(botId, rule.tool, rule.withInterrupt ? part.approval?.id : undefined, rule.providerTool),
      approve: async () => setNoted((await respond(true)) === "waiting"),
    });
    if (outcome === "not_saved") setFailure("not_saved");
    if (outcome === "not_sent") setFailure("saved_not_sent");
    setSending(false);
  }

  const disabled = sending || running || noted;
  return (
    <div className="mt-2 flex flex-col gap-2">
      <ApprovalDetails details={details} />
      {part.argsText && <FullApprovalArguments text={part.argsText} />}
      {/* An approval row: the question on the left, the answers on the right. */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {part.approval?.prompt && <p className="min-w-0 grow basis-40 break-words">{part.approval.prompt}</p>}
        <div className="ml-auto flex flex-wrap gap-2">
          <Button size="sm" disabled={disabled} onClick={() => void answer(true)}>
            {handOff ? "I did it myself" : "Approve"}
          </Button>
          {rule && (
            <Button
              size="sm"
              variant="outline"
              disabled={disabled}
              aria-describedby={noteId}
              onClick={() => void answerAlwaysAllow()}
            >
              {fetchHost ? `Always allow ${fetchHost}` : savedKey ? "Always allow this key" : "Always allow"}
            </Button>
          )}
          <Button size="sm" variant="outline" disabled={disabled} onClick={() => void answer(false)}>
            {handOff ? "Don't do it" : "Reject"}
          </Button>
        </div>
      </div>
      {rule && (
        <p id={noteId} className="text-xs text-muted-foreground">
          {savedKey ? "This bot can use this key at its saved origin without asking. A deny rule still wins."
            : `Always allow runs ${fetchHost ? `fetch_url for ${fetchHost}` : "this tool"} for this bot without asking from now on. A deny rule still wins.`}
        </p>
      )}
      {noted && (
        <p role="status" className="text-xs text-muted-foreground">
          Your answer is noted. It is sent once every approval the agent is waiting for has an answer.
        </p>
      )}
      {failure && (
        <p role="alert" className="text-xs text-muted-foreground">
          {FAILURE_MESSAGES[failure]}
        </p>
      )}
    </div>
  );
}

/** A subagent's text: its working notes, as markdown, without a bubble. */
const SubagentText: TextMessagePartComponent = ({ text }) =>
  text.trim() === "" ? null : (
    <div className="text-sm leading-relaxed break-words text-muted-foreground">
      <MarkdownText />
    </div>
  );

/** The subagents a call started, nested under it, with the real thread handed down (ParentThread). */
function SubagentRuns({ children }: { children: (props: { message: ThreadMessage }) => ReactNode }) {
  const parent = useContext(ParentThreadContext);
  const submit = useAgUiSubmitInterruptResponses();
  const { interrupts, running } = useRunState();
  return (
    <ParentThreadContext.Provider value={parent ?? { interrupts, running, submit }}>
      <MessagePartPrimitive.Messages>{children}</MessagePartPrimitive.Messages>
    </ParentThreadContext.Provider>
  );
}

function subagentNeedsInput(message: ThreadMessage, interrupts: readonly AgUiInterrupt[]): boolean {
  if (message.status?.type === "requires-action") return true;
  if (interrupts.some((interrupt) => interrupt.metadata?.ownbot &&
    (interrupt.metadata.ownbot as { subagentRunId?: string }).subagentRunId === message.id)) return true;
  return message.role === "assistant" && message.content.some((part) => {
    if (part.type !== "tool-call") return false;
    if (part.interrupt || (part.approval && part.approval.approved === undefined && !part.approval.resolution)) return true;
    if (part.result === undefined && message.status.type === "running") {
      const { name } = storedCallTarget({ name: part.toolName, arguments: part.argsText });
      if (name === ASK_USER_TOOL || name === ASK_UI_TOOL) return true;
    }
    return part.messages?.some((child) => subagentNeedsInput(child, interrupts)) ?? false;
  });
}

function SubagentRun({ message, assignment, result, toolCallId }: { message: ThreadMessage; toolCallId: string; assignment?: string | undefined; result?: string | undefined }) {
  const { interrupts, running } = useRunState();
  const needsInput = subagentNeedsInput(message, interrupts);
  const meta = message.metadata.custom[AG_UI_NAMESPACE] as { name?: unknown; description?: unknown; result?: unknown } | undefined;
  const role = typeof meta?.name === "string" ? meta.name.replace(/[_-]+/g, " ").trim() : "";
  const title = role ? role[0]!.toUpperCase() + role.slice(1) : "Subagent";
  const description = typeof meta?.description === "string" ? meta.description : undefined;
  const task = assignment && (!description || assignment.startsWith(description)) ? assignment : description;
  const status = message.status;
  const state = status?.type === "complete" ? "done"
    : status?.type === "incomplete" && status.reason === "error" ? "failed"
    : status?.type === "running" && running ? "running" : "stopped";
  let resultIndex = -1;
  if (state === "done" && message.role === "assistant") {
    for (const [index, part] of message.content.entries()) {
      if (part.type === "text" && part.text.trim()) resultIndex = index;
    }
  }
  const finalPart = resultIndex >= 0 && message.role === "assistant" ? message.content[resultIndex] : undefined;
  const finalText = finalPart?.type === "text" ? finalPart.text : undefined;
  const childResult = typeof meta?.result === "string" ? meta.result : undefined;
  const matchingText = childResult && [finalText, result].find((text) => text?.startsWith(childResult));
  const markdown = matchingText || childResult || result || finalText;
  const duplicate = finalText !== undefined && markdown !== undefined && finalText.trim() === markdown.trim();

  return <ToolLine label={title} detail={task?.split(/\r?\n/, 1)[0]} icon="robot" running={state === "running"}
    failed={state === "failed"} reveal={needsInput} runningToolIds={[toolCallId]} data-subagent={title} data-state={state}>
    {task && <p className="whitespace-pre-wrap text-muted-foreground">{task}</p>}
    <ToolParts Text={SubagentText} omitPart={duplicate ? resultIndex : undefined} />
    {markdown && <TextMessagePartProvider text={markdown}><MarkdownText smooth={false} images="link" /></TextMessagePartProvider>}
  </ToolLine>;
}

const SubagentCards: ToolCallMessagePartComponent = (part) => {
  const assignment = textArg(part.args, "description") ?? textArg(part.args, "task");
  // A shared tool result cannot be attributed to a particular child of a parallel call.
  const result = part.messages?.length === 1 && part.result !== undefined ? toolResultText(part.result) : undefined;
  return <div className="min-w-0 space-y-2"><SubagentRuns>
    {({ message }) => <SubagentRun message={message} assignment={assignment} result={result} toolCallId={part.toolCallId} />}
  </SubagentRuns></div>;
};

/** The error code the agent noted for this call's result while the run was on screen. */
function useLiveToolError(part: ToolCallMessagePartProps): string | undefined {
  const threadId = useAuiState((state) => state.threadListItem.remoteId);
  return liveToolError(threadId, part.toolCallId);
}

/**
 * The command output this call showed while it ran: the sandbox.command data part react-ag-ui
 * keeps live (and the history adapter and resume fold rebuild) for this call, checked against the
 * contract; undefined when there is none.
 */
function useCommandActivity(toolCallId: string): SandboxCommandActivity | undefined {
  const data = useAuiState((state) => {
    for (const entry of state.message.content) {
      if (entry.type !== "data" || entry.name !== ACTIVITY_PART_NAME) continue;
      const value = entry.data as { toolCallId?: unknown } | null;
      if (value?.toolCallId === toolCallId) return entry.data;
    }
    return undefined;
  });
  const parsed = data === undefined ? undefined : SandboxCommandActivitySchema.safeParse(data);
  return parsed?.success ? parsed.data : undefined;
}

/**
 * Command output as plain text in a scrollable monospace block, stderr marked; it follows the end
 * while the command runs (an instant jump, so reduced motion is respected), unless the person
 * scrolled up to read.
 */
function CommandOutput({ activity }: { activity: SandboxCommandActivity }) {
  const log = useRef<HTMLPreElement>(null);
  const pinned = useRef(true);
  const running = activity.status === "running";
  useEffect(() => {
    const element = log.current;
    if (element && running && pinned.current) element.scrollTop = element.scrollHeight;
  }, [activity, running]);
  const ended = running ? "Running…" : activity.exitCode !== undefined && activity.exitCode !== null ? `Exit code ${activity.exitCode}` : COMMAND_STATUS_LABELS[activity.status];
  return (
    <>
      <p className="mt-2 text-xs text-muted-foreground">
        Output · {ended}
        {activity.truncated ? " · output cut" : ""}
      </p>
      <pre
        ref={log}
        role="log"
        aria-label="Command output"
        onScroll={(event) => {
          const element = event.currentTarget;
          pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight < 8;
        }}
        className="mt-1 max-h-60 overflow-auto rounded-md bg-accent p-2 font-mono text-xs break-words whitespace-pre-wrap"
      >
        {activity.chunks.length === 0 ? <span className="text-muted-foreground">No output yet.</span> : activity.chunks.map((chunk, index) => (
          <span key={index} data-stream={chunk.stream} className={chunk.stream === "stderr" ? "text-muted-foreground" : undefined}>
            {chunk.text}
          </span>
        ))}
      </pre>
    </>
  );
}

const COMMAND_STATUS_LABELS: Record<SandboxCommandActivity["status"], string> = {
  waiting: "Waiting for approval on your computer…",
  running: "Running…",
  completed: "Done",
  failed: "Failed",
  cancelled: "Stopped",
};

function screenActionSummary(result: Record<string, unknown> | undefined) {
  const coordinates = textArg(result, "screenCoordinates");
  switch (result?.screenAction) {
    case "click_element": return "Clicked an app control";
    case "set_value": return "Set control text";
    case "click": return `Clicked at ${coordinates}`;
    case "type": {
      const count = textArg(result, "characterCount");
      return `Typed ${count} ${count === "1" ? "character" : "characters"}`;
    }
    case "key": return `Pressed ${textArg(result, "screenKeys")}`;
    case "scroll": return `Scrolled at ${coordinates}`;
    case "drag": return `Dragged from ${coordinates?.replace(" → ", " to ")}`;
    case "move_pointer": return `Moved pointer to ${coordinates}`;
    case "activate_window": return "Brought the window to the front";
    default: return undefined;
  }
}

function ToolCallLine({ part }: { part: ToolCallMessagePartProps }) {
  const apps = useContext(ToolAppCatalog);
  const activity = useCommandActivity(part.toolCallId);
  const { name: target, arguments: inputText } = storedCallTarget({ name: part.toolName, arguments: part.argsText });
  const desktopCommand = target === USER_COMPUTER_COMMAND_TOOL;
  const screenInput = target === USER_COMPUTER_WINDOWS_TOOL || isUserComputerScreenAction(target);
  const desktopFile = USER_COMPUTER_FILE_TOOLS.includes(target);
  const waitingOnComputer = (desktopCommand || screenInput) && activity?.status === "waiting" && part.result === undefined;
  const liveError = useLiveToolError(part);
  const { interrupts, running } = useRunState();
  const interrupt = interrupts.find((item) => item.id === part.approval?.id);
  const now = useNow(interrupt?.expiresAt ? 1000 : false);
  const metadata = InterruptOriginSchema.safeParse(interrupt?.metadata?.ownbot);
  const skillPreview = metadata.data?.skillPreview;
  const outcome = toolLineOutcome({ ...part, liveError, expiresAt: interrupt?.expiresAt, now });
  const content = toolLineContent(part, interrupt?.metadata);
  const pendingApproval = outcome.state === "waiting" && part.approval?.approved === undefined && part.approval !== undefined;
  const task = readTaskCreateResult(part);
  if (supersededStep(part, liveError)) return null;
  if (task) return <ChatTaskCard id={task.taskId} />;
  if (isRichUiTool(target) && outcome.state === "done" && !outcome.failed && !outcome.refused) return null;

  const result = part.result;
  const fileResult = USER_COMPUTER_TOOLS.includes(target) ? computerResult(result) : undefined;
  const windows = target === USER_COMPUTER_WINDOWS_TOOL ? UserComputerWindowsSchema.safeParse(fileResult?.windows).data : undefined;
  const controls = target === USER_COMPUTER_UI_TREE_TOOL ? UserComputerUiNodesSchema.safeParse(fileResult?.nodes).data : undefined;
  const screenSummary = screenInput ? screenActionSummary(fileResult) : undefined;
  const screenEnded = fileResult?.screenOpened && activity?.status === "completed";
  const tookOver = screenEnded && activity?.chunks.some((chunk) => chunk.text === "user_took_over");
  const screenState = (tookOver || fileResult?.screenReason === "user_took_over") ? "You took over the screen"
    : fileResult?.screenReason === "denied" ? "Screen control denied"
    : fileResult?.screenState === "ended" || screenEnded || (fileResult?.screenOpened && !running) ? "Screen control ended"
    : screenInput && (fileResult?.screenOpened || activity?.status === "running") ? "Screen control active" : undefined;
  const count = desktopFile && typeof fileResult?.count === "number" ? fileResult.count : undefined;
  const fileSize = desktopFile ? fileResult?.bytes ?? fileResult?.sizeBytes : undefined;
  const diff = desktopFile && typeof fileResult?.diff === "string" ? fileResult.diff : undefined;
  const search = target === "web_search" ? searchResult(result) : undefined;
  const input = screenInput ? undefined : desktopCommand ? redactCliOutput(inputText) : inputText;
  const commandArgs = target === part.toolName ? part.args : part.args.arguments;
  const command = desktopCommand ? textArg(commandArgs, "command") : undefined;
  const resultText = outcome.result;
  const resultCopy = controls ? controls.map(({ name, role }) => name ? `${name} (${role})` : role).join("\n")
    : diff ?? resultText;

  if (pendingApproval) return <section role="group" aria-label="Waiting for your approval" data-tool={target} data-state="waiting"
    className="my-1.5 w-full rounded-lg border border-border p-3 text-sm">
    <div className="flex items-center gap-2 font-medium"><IconShieldQuestion className="size-4" />{content.label}</div>
    {skillPreview && <SkillPackageDetails {...skillPreview} />}
    <ApprovalActions part={part} />
  </section>;

  if (part.messages?.length) return <SubagentCards {...part} />;

  const extra = target === SECRET_REQUEST_TOOL ? secretRequestSummary(inputText) : undefined;
  const details = Boolean(input && input !== "{}" || resultText !== undefined || activity || screenState);
  return <>
    <ToolLine {...content} {...outcome} logo={readToolApp(part, apps)?.logo} data-tool={target} data-state={outcome.state} runningToolIds={[part.toolCallId]}>
      {details ? <>
        {input && input !== "{}" && <>
          <TraceField label="Input" value={command ? redactCliOutput(command) : input} />
          <pre className="mt-1 max-h-40 overflow-auto rounded-md bg-accent p-2 font-mono text-xs break-words whitespace-pre-wrap">{extra ?? input}</pre>
        </>}
        {activity && !desktopFile && !screenInput && !waitingOnComputer && <CommandOutput activity={activity} />}
        {screenSummary && <p>{screenSummary}</p>}
        {screenState && <p role="status">
          {screenState}{screenState === "Screen control active" && fileResult?.screenReason === "user_takeover_unavailable" && " · Automatic takeover detection unavailable"}
        </p>}
        {resultText !== undefined && resultCopy !== undefined && <>
          <TraceField label="Result" value={resultCopy} />
          {count !== undefined && <p>{count.toLocaleString()} {target === "my_computer_search"
            ? count === 1 ? "match" : "matches" : count === 1 ? "file" : "files"}</p>}
          {typeof fileSize === "number" && <p>{fileSize.toLocaleString()} bytes</p>}
          {diff ? <pre aria-label="File diff" className="mt-1 max-h-52 overflow-auto whitespace-pre-wrap break-words rounded-md bg-accent p-2 font-mono text-xs">
            {diff.split("\n").map((line, index) => <span key={index} className={line.startsWith("+") ? "text-success"
              : line.startsWith("-") ? "text-destructive" : undefined}>{line}{"\n"}</span>)}
          </pre> : search ? <>
            {search.answer && <p className="mt-1 whitespace-pre-wrap break-words text-xs">{search.answer}</p>}
            <ul className="mt-1 max-h-40 space-y-2 overflow-auto rounded-md bg-accent p-2 text-xs">
              {search.sources.map((hit, index) => <li key={`${hit.url}-${index}`} className="break-words">
                <a href={hit.url} target="_blank" rel="noopener noreferrer" className="font-medium underline">{hit.title}</a>
                <span className="block text-muted-foreground">{new URL(hit.url).hostname}{hit.snippet ? ` · ${hit.snippet}` : ""}</span>
              </li>)}
            </ul>
          </> : controls ? <ul className="mt-1 space-y-1 break-words">
            {controls.map(({ element, name, role }) => <li key={element}>{name ? `${name} (${role})` : role}</li>)}
          </ul> : windows ? windows.length ? <ul className="mt-1 list-inside list-disc break-words">
            {windows.map(({ id, title, app }) => <li key={id}><bdi>{title || app || "Untitled window"}</bdi></li>)}
          </ul> : <p>No open windows</p> : <TextMessagePartProvider text={forDisplay(resultText)}>
            <MarkdownText smooth={false} images="link" />
          </TextMessagePartProvider>}
        </>}
      </> : undefined}
    </ToolLine>
    {waitingOnComputer && <p role="status" className="text-xs text-muted-foreground">{COMMAND_STATUS_LABELS.waiting}</p>}
  </>;
}

function TraceField({ label, value }: { label: string; value: string }) {
  return <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
    <span>{label}</span><CodeBlockCopyButton label={label} value={value} />
  </div>;
}

function computerResult(value: unknown) {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return undefined; }
  }
  return value && typeof value === "object" ? value as {
    bytes?: number; sizeBytes?: number; count?: number; diff?: string; screenAction?: string; screenCoordinates?: string; screenKeys?: string;
    characterCount?: string; screenState?: string; screenReason?: string; screenOpened?: boolean;
    windows?: unknown; nodes?: unknown;
  } : undefined;
}

const textArg = (args: unknown, key: string): string | undefined => {
  const value = typeof args === "object" && args !== null ? (args as Record<string, unknown>)[key] : undefined;
  return typeof value === "string" && value !== "" ? value : undefined;
};

function searchResult(value: unknown) {
  let parsed = value;
  if (typeof parsed === "string") {
    try { parsed = JSON.parse(parsed); } catch { return undefined; }
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const answer = "answer" in parsed && typeof parsed.answer === "string" ? parsed.answer : undefined;
  const list = "sources" in parsed ? parsed.sources : "results" in parsed ? parsed.results : undefined;
  if (!Array.isArray(list)) return undefined;
  const sources = list.filter((hit): hit is { title: string; url: string; snippet?: string } =>
    hit && typeof hit.title === "string" && typeof hit.url === "string" && hostOf(hit.url) !== undefined &&
    (hit.snippet === undefined || typeof hit.snippet === "string"));
  return { answer, sources };
}

const RenameThreadCall: ToolCallMessagePartComponent = (part) => {
  const aui = useAui();
  const liveError = useLiveToolError(part);
  const done = toolCardState({ ...part, liveError, now: 0 }) === "done";
  const wasDone = useRef(done);
  useEffect(() => {
    if (done && !wasDone.current) void aui.threads().reload();
    wasDone.current = done;
  }, [done, aui]);
  return <ToolCallLine part={part} />;
};

export const toolRenderers = {
  by_name: { rename_thread: RenameThreadCall },
  Fallback: ((part) => <ToolCallLine part={part} />) satisfies ToolCallMessagePartComponent,
};

function ThreadVisual({ data }: { data: unknown }) {
  const threadId = useAuiState((state) => state.threadListItem.remoteId);
  // A visual the answer places at a marker shows there instead.
  const placed = useAuiState((state) => isPlacedVisual(state.thread.messages, data));
  return placed ? null : <A2uiSurfacePart data={data} threadId={threadId} />;
}

function ThreadPlan({ data }: { data: unknown }) {
  const running = useAuiState((state) => state.message.status?.type === "running");
  return <PlanPart data={data} running={running} />;
}

const visualParts = { by_name: { [A2UI_PART_NAME]: ThreadVisual, [PLAN_PART_NAME]: ThreadPlan } };

export function ToolParts({ Text, omitPart }: { Text: TextMessagePartComponent; omitPart?: number | undefined }) {
  const shared = useMessageParts();
  const message = useAuiState((state) => state.message);
  const threadId = useAuiState((state) => state.threadListItem.remoteId);
  const { running } = useRunState();
  if (message.role !== "assistant") return null;

  const parts = shared?.parts ?? visibleParts(message, -1, threadId, omitPart);
  const components = { Text, Reasoning, tools: toolRenderers, data: visualParts };
  const renderPart = ({ index, part, messageIndex, messageId }: PartRef) => {
    const rendered = <MessagePrimitive.PartByIndex index={index} components={components} />;
    const drawn = part.type === "text" ? <VisualTextPartIndex.Provider value={index}>{rendered}</VisualTextPartIndex.Provider> : rendered;
    const name = part.type === "tool-call" ? toolLineContent(part).label
      : part.type === "data" ? (part.name === PLAN_PART_NAME ? "Plan" : "Visual") : undefined;
    const bounded = name ? <ToolRenderBoundary name={name}>{drawn}</ToolRenderBoundary> : drawn;
    return messageId === message.id ? bounded : <MessageByIndexProvider index={messageIndex}>{bounded}</MessageByIndexProvider>;
  };
  const renderGroup = (group: BrowserGroup) => <ToolRenderBoundary name="Browser activity">
    <BrowserActivity steps={group.map(({ item, details }) => ({
      id: rowKey(item), details, line: renderPart(item),
      runningToolId: item.running && item.part.type === "tool-call" ? item.part.toolCallId : undefined,
    }))} active={running && group.some(({ item }) => item.running)} />
  </ToolRenderBoundary>;

  if (!shared) return groupBrowserSteps(parts, (item) => browserDetails(item, threadId)).map((row) =>
    row.kind === "browser" && row.steps.length > 1
      ? <Arriving key={rowKey(row.steps[0]!.item)}>{renderGroup(row.steps)}</Arriving>
      : (row.kind === "step" ? [row.item] : row.steps.map(({ item }) => item)).map((item) =>
        <Arriving key={rowKey(item)}>{renderPart(item)}</Arriving>));

  return parts.map((item) => {
    const key = rowKey(item);
    const group = shared.groups.get(item);
    return item.part.type === "text"
      ? <VisualTextPartIndex.Provider key={key} value={item.index}><MessagePrimitive.PartByIndex index={item.index} components={components} /></VisualTextPartIndex.Provider>
      : <Arriving key={key} delay={shared.delays.get(key) ?? 0}>{group ? renderGroup(group) : renderPart(item)}</Arriving>;
  });
}
