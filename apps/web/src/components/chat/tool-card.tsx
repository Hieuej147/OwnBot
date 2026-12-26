// Trace boundary integration and result layout adapted from OpenBot (MIT, Copyright (c) 2026 CopilotKit).
import { isUserComputerScreenAction, USER_COMPUTER_SCREENSHOT_TOOL, USER_COMPUTER_WINDOWS_TOOL, USER_COMPUTER_UI_TREE_TOOL, UserComputerUiNodesSchema, UserComputerWindowsSchema, A2UI_PART_NAME, ASK_UI_TOOL, ASK_USER_TOOL, CLAUDE_TODO_TOOL, isRichUiTool, UI_SHOW_TOOL, USER_COMPUTER_COMMAND_TOOL, USER_COMPUTER_FILE_TOOLS, USER_COMPUTER_TOOLS, redactCliOutput } from "@ownbot/contracts";
import { A2uiSurfacePart } from "./a2ui-surface";
import { isPlacedVisual } from "./placed-visual";
import { createContext, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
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
import { IconAlertCircle, IconBan, IconCheck, IconCircleOff, IconClock, IconLoader2, IconShieldQuestion, IconX } from "@tabler/icons-react";
import { allowToolForBot } from "../../api/policy-rules";
import { type BatchOutcome, approvalBatch, asksFromSubagent, isAgentApproval, isHandOff } from "../../lib/chat/approval-batch";
import { Button } from "../ui/button";
import { TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceDescription, TraceIcon, TraceLine, TraceTitle } from "../ui/trace";
import { CONNECTORS_LOAD_TOOL, CONNECTORS_SEARCH_TOOL, InterruptOriginSchema, PROVIDER_ACTIVITY_TOOL, RUN_AGENT_TOOL, SECRET_REQUEST_TOOL, STEP_LABEL_TOOLS, stepLabel, type SandboxCommandActivity, SandboxCommandActivitySchema, storedCallTarget } from "@ownbot/contracts";
import { ACTIVITY_PART_NAME, PLAN_PART_NAME, approvalDetails, browserStepDetails, forDisplay, groupBrowserSteps, readTaskCreateResult, reasoningFlags, traceDuration, traceToolName } from "@ownbot/client-core";
import { ChatTaskCard } from "../tasks/chat-task-card";
import { PlanPart } from "./plan-card";
import { ApprovalDetails, FullApprovalArguments } from "../approvals/approval-details";
import { TOOL_CARD_STATE_LABELS, alwaysAllow, alwaysAllowRule, hostOf, mcpToolLabel, secretRequestSummary, storedToolError, toolCardState, toolResultText, type ToolCardState } from "../../lib/chat/tool-card";
import { useNow } from "../../hooks/use-now";
import { liveToolError } from "../../lib/chat/live-tool-errors";
import { useChatBotId } from "../../lib/chat/chat-bot";
import { threadActivityParts } from "../../lib/chat/thread-activity";
import type { AvatarMotionId } from "../../lib/avatar/avatar-motion";
import type { BotRecord } from "../../lib/bots/types";
import { Avatar } from "../bots/bot-avatar";
import MarkdownText from "./markdown-text";
import { Reasoning, reasoningTitle, TurnStepsDisclosure } from "./reasoning";
import { Arriving, createFirstPaintDelays } from "./arriving";
import { BrowserActivity } from "./browser-activity";
import { ToolRenderBoundary } from "./tool-boundary";
import { CodeBlockCopyButton } from "../ui/code-block";
import { SkillPackageDetails } from "../skills/skill-package-details";

/** Where react-ag-ui keeps its fields on a message: metadata.custom[AG_UI_METADATA_NAMESPACE]. */
const AG_UI_NAMESPACE = "agui";

const STATE_ICONS: Record<ToolCardState, ReactNode> = {
  running: <IconLoader2 />,
  waiting: <IconShieldQuestion />,
  done: <IconCheck />,
  failed: <IconAlertCircle />,
  rejected: <IconX />,
  cancelled: <IconBan />,
  expired: <IconClock />,
  stopped: <IconCircleOff />,
};

const traceStatus = (state: ToolCardState): "running" | "error" | "pending" | undefined =>
  state === "running" ? "running" : state === "waiting" ? "pending" : state === "done" ? undefined : "error";

interface ToolCardProps {
  part: ToolCallMessagePartProps;
  /** What the tool does, in words. */
  title: string;
  /** What this call does with its arguments, in words; absent shows nothing. */
  summary?: ReactNode;
  showState?: boolean;
}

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

function isInlinePart(part: ThreadAssistantMessagePart): boolean {
  if (part.type === "reasoning") return false;
  if (part.type === "text") return !!part.text.trim();
  if (part.type === "data") return part.name !== ACTIVITY_PART_NAME;
  if (part.type !== "tool-call") return true;
  const target = storedCallTarget({ name: part.toolName, arguments: part.argsText }).name;
  return !!(readTaskCreateResult(part) || part.approval || part.interrupt || part.mcp?.app || target === ASK_USER_TOOL ||
    target === USER_COMPUTER_COMMAND_TOOL || target === USER_COMPUTER_SCREENSHOT_TOOL ||
    target === USER_COMPUTER_WINDOWS_TOOL || target === USER_COMPUTER_UI_TREE_TOOL || isUserComputerScreenAction(target) || isRichUiTool(target)
    || part.messages?.some((message) => message.status?.type === "requires-action" ||
      (message.role === "assistant" && message.content.some((child) =>
        (child.type === "tool-call" || child.type === "data") && isInlinePart(child)))));
}

type TurnStep = {
  messageId: string; messageIndex: number; partIndex: number;
  browser?: ReturnType<typeof browserStepDetails>; breakBefore: boolean;
};
type StepGroup = {
  id: string;
  anchorPart?: number;
  startedAt: number;
  endedAt: number;
  steps: TurnStep[];
  breakBefore?: boolean;
  toolCallIds: Set<string>;
  reasoningIds: Set<string>;
  anonymousReasoningCount: number;
  interrupted: boolean;
  title?: string | undefined;
};
type TurnSteps = {
  running: boolean;
  waiting: boolean;
  group: StepGroup;
  finalTextMessageId?: string | undefined;
};
type MessageSteps = { turn: TurnSteps; inline: number[]; groups: StepGroup[]; subagents: number[] };
const TurnStepsContext = createContext<{
  byMessage: ReadonlyMap<string, MessageSteps>;
  hasActiveSteps: boolean;
  externalSubagents: boolean;
  activityAvatar: ReactNode;
  delays: ReadonlyMap<string, number>;
} | null>(null);

function newGroup(id: string, at: number): StepGroup {
  return {
    id, startedAt: at, endedAt: at, steps: [],
    toolCallIds: new Set(), reasoningIds: new Set(), anonymousReasoningCount: 0, interrupted: false,
  };
}

function newTurn(message: ThreadMessage): TurnSteps {
  return { running: false, waiting: false, group: newGroup(message.id, message.createdAt.getTime()) };
}

function collectMessageSteps(
  turn: TurnSteps, message: ThreadMessage & { role: "assistant" }, messageIndex: number, threadId: string | undefined,
  externalSubagents: boolean, omitPart?: number,
): MessageSteps {
  const inline: number[] = [];
  const groups: StepGroup[] = [];
  const subagents: number[] = [];
  for (const [partIndex, part] of message.content.entries()) {
    if (partIndex === omitPart) continue;
    if (part.type === "tool-call") {
      turn.finalTextMessageId = undefined;
      if (supersededStep(part, liveToolError(threadId, part.toolCallId))) continue;
      if (externalSubagents && part.messages?.length) {
        inline.push(partIndex);
        subagents.push(partIndex);
        const nextGroupId = turn.group.steps.length ? `${message.id}:${part.toolCallId}` : turn.group.id;
        turn.group = newGroup(nextGroupId, message.createdAt.getTime());
        continue;
      }
      // Inline approvals and visuals still count as steps.
      turn.group.toolCallIds.add(part.toolCallId);
    }
    if (part.type === "text" && part.text.trim()) turn.finalTextMessageId = message.id;
    const inlinePart = isInlinePart(part);
    if (!inlinePart && part.type !== "reasoning" && part.type !== "tool-call") continue;
    const group = turn.group;
    if (group.anchorPart === undefined) {
      group.anchorPart = partIndex;
      groups.push(group);
    }
    // Only steps extend the turn: a card posted later must not stretch "Thought for".
    if (!inlinePart) group.endedAt = Math.max(group.endedAt, message.createdAt.getTime());
    if (part.type === "reasoning" || part.type === "tool-call") {
      const timing = part.timing;
      if (timing) {
        group.startedAt = Math.min(group.startedAt, timing.startedAt);
        group.endedAt = Math.max(group.endedAt, timing.completedAt ?? timing.startedAt);
      }
    }
    if (inlinePart) {
      inline.push(partIndex);
      group.breakBefore = true;
      continue;
    }
    group.steps.push({ messageId: message.id, messageIndex, partIndex, breakBefore: group.breakBefore ?? false,
      browser: part.type === "tool-call" ? browserStepDetails(part, liveToolError(threadId, part.toolCallId)) : undefined });
    group.breakBefore = false;
    if (part.type === "reasoning") {
      const id = part.providerMetadata?.agui?.reasoningId;
      if (typeof id === "string") group.reasoningIds.add(id);
      else group.anonymousReasoningCount++;
      group.title = reasoningTitle(part.text) ?? group.title;
      group.interrupted ||= reasoningFlags(part, threadId).interrupted;
    }
  }
  return { turn, inline, groups, subagents };
}

/** Group ordered steps across messages, starting a new group at each subagent call. */
export function TurnStepsProvider({ bot, motion, waitingApproval, children }: {
  bot?: Pick<BotRecord, "id" | "avatar" | "color"> & Partial<Pick<BotRecord, "runtime">>;
  motion?: AvatarMotionId | undefined;
  waitingApproval?: boolean | undefined;
  children: ReactNode;
}) {
  const messages = useAuiState((state) => state.thread.messages);
  const running = useAuiState((state) => state.thread.isRunning);
  const threadId = useAuiState((state) => state.threadListItem.remoteId);
  const byMessage = new Map<string, MessageSteps>();
  const externalSubagents = bot?.runtime?.kind !== "cli";
  let turn: TurnSteps | undefined;
  for (const [index, message] of messages.entries()) {
    if (message.role === "system") continue;
    if (!turn || message.role === "user") turn = newTurn(message);
    if (message.role === "assistant") byMessage.set(message.id, collectMessageSteps(turn, message, index, threadId, externalSubagents));
  }
  const activity = threadActivityParts(messages, running, waitingApproval);
  if (turn) {
    turn.waiting = activity.waiting;
    turn.running = running && !activity.waiting && messages.at(-1)?.status?.type !== "requires-action";
  }
  const hasActiveSteps = !!turn && (turn.running || turn.waiting) && turn.group.steps.length > 0;
  const avatarMotion = activity.waiting ? "waiting" : motion ?? activity.motion;
  const activityAvatar = bot && hasActiveSteps
    ? <Avatar bot={bot} size="sm" className="size-6" motion={avatarMotion} aria-hidden="true" />
    : null;
  const arrivals = useMemo(() => createFirstPaintDelays(), [threadId]);
  const ids = messages.flatMap((message) => {
    if (message.role !== "assistant") return [];
    const layout = byMessage.get(message.id);
    if (!layout) return [];
    const rows = layout.groups.filter((group) => group.steps.length > 0).map((group) => ({
      id: group.id, index: group.anchorPart!,
    }));
    for (const index of layout.inline) {
      if (message.content[index]?.type !== "text") rows.push({ id: partRowId(message.id, index), index });
    }
    return rows.sort((left, right) => left.index - right.index).map(({ id }) => id);
  });
  const hasMessages = messages.length > 0;
  useEffect(() => { if (hasMessages) arrivals.settle(); }, [arrivals, hasMessages]);
  const delays = new Map(ids.map((id, index) => [id, arrivals.delayFor(id, index, ids.length)]));
  return <TurnStepsContext.Provider value={{ byMessage, hasActiveSteps, activityAvatar, externalSubagents, delays }}>{children}</TurnStepsContext.Provider>;
}

export function useHasActiveTurnSteps(): boolean {
  return useContext(TurnStepsContext)?.hasActiveSteps ?? false;
}

export function useMessageActions(): boolean {
  const disclosure = useContext(TurnStepsContext);
  const id = useAuiState((state) => state.message.id);
  const role = useAuiState((state) => state.message.role);
  const turn = disclosure?.byMessage.get(id)?.turn;
  return role !== "assistant" || !turn || (!turn.running && !turn.waiting && turn.finalTextMessageId === id);
}

/** A message whose parts were moved into another message's steps row uses no transcript space. */
export function useStepOnlyMessage(): boolean {
  const disclosure = useContext(TurnStepsContext);
  const id = useAuiState((state) => state.message.id);
  const message = disclosure?.byMessage.get(id);
  return !!message && message.inline.length === 0 && message.groups.every((group) => group.steps.length === 0);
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
function ApprovalActions({ part, onAnswered }: { part: ToolCallMessagePartProps; onAnswered: () => void }) {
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
      onAnswered();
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
    if (outcome === "done") onAnswered();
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

const SUBAGENT_STATE: Record<string, { state: ToolCardState; label: string }> = {
  running: { state: "running", label: "Working" },
  "requires-action": { state: "waiting", label: "Waiting for your approval" },
  complete: { state: "done", label: "Done" },
  incomplete: { state: "failed", label: "Failed" },
};

/** A subagent's text: its working notes, as markdown, without a bubble. */
const SubagentText: TextMessagePartComponent = ({ text }) =>
  text.trim() === "" ? null : (
    <div className="text-sm leading-relaxed break-words text-muted-foreground">
      <MarkdownText />
    </div>
  );

/**
 * One subagent a call started (its nested message, as react-ag-ui builds it live and the history
 * adapter on reload): its name and how it is doing, and what it did — open while it works, folded
 * away once it ended; the person can open or close it either way.
 */
function LegacySubagentRun({ message }: { message: ThreadMessage }) {
  const name = (message.metadata.custom[AG_UI_NAMESPACE] as { name?: unknown } | undefined)?.name;
  const { state, label } = SUBAGENT_STATE[message.status?.type ?? "complete"] ?? SUBAGENT_STATE.complete!;
  const ended = state === "done" || state === "failed";
  const [open, setOpen] = useState(!ended);
  const wasEnded = useRef(ended);
  const wasWaiting = useRef(state === "waiting");
  useEffect(() => {
    if (ended && !wasEnded.current) setOpen(false);
    if (state === "waiting" && !wasWaiting.current) setOpen(true);
    wasEnded.current = ended;
    wasWaiting.current = state === "waiting";
  }, [ended, state]);
  const title = typeof name === "string" && name !== "" ? name : "Subagent";

  return (
    <TraceCollapsible
      open={open}
      onOpenChange={setOpen}
      data-subagent={title}
      data-state={state}
      className="mt-1"
    >
      <TraceCollapsibleTrigger className="w-full text-xs">
        <TraceLine status={traceStatus(state)} className="w-full">
          <TraceIcon>{STATE_ICONS[state]}</TraceIcon>
          <TraceTitle>{title}</TraceTitle>
          {state === "failed" && <TraceDescription>{label}</TraceDescription>}
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent keepMounted className="ml-2 mt-1 border-l border-border pl-3">
        <ToolParts Text={SubagentText} />
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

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

function SubagentRun({ message, assignment, result }: { message: ThreadMessage; assignment?: string | undefined; result?: string | undefined }) {
  const { interrupts, running } = useRunState();
  const needsInput = subagentNeedsInput(message, interrupts);
  const [open, setOpen] = useState(false);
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

  return (
    <TraceCollapsible open={needsInput || open} onOpenChange={setOpen}
      data-subagent={title} data-state={state} className="max-w-full rounded-md border border-border">
      <TraceCollapsibleTrigger className="w-full px-2 py-1.5 text-xs motion-reduce:[&_*]:transition-none">
        <TraceLine status={needsInput ? "pending" : traceStatus(state)} className="flex-1">
          <TraceIcon>{STATE_ICONS[state]}</TraceIcon>
          <span className="min-w-0 flex-1">
            <TraceTitle className="block">{title}</TraceTitle>
            {task && <TraceDescription className="block truncate">{task.split(/\r?\n/, 1)[0]}</TraceDescription>}
          </span>
          <TraceDescription className="shrink-0">{state === "stopped" ? "Stopped" : TOOL_CARD_STATE_LABELS[state]}</TraceDescription>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent keepMounted className="space-y-2 px-3 pb-2 text-sm wrap-anywhere">
        {task && <p className="whitespace-pre-wrap text-muted-foreground">{task}</p>}
        <ToolParts Text={SubagentText} omitPart={duplicate ? resultIndex : undefined} />
        {markdown && <TextMessagePartProvider text={markdown}><MarkdownText smooth={false} images="link" /></TextMessagePartProvider>}
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

const SubagentCards: ToolCallMessagePartComponent = (part) => {
  const assignment = textArg(part.args, "description") ?? textArg(part.args, "task");
  // A shared tool result cannot be attributed to a particular child of a parallel call.
  const result = part.messages?.length === 1 && part.result !== undefined ? toolResultText(part.result) : undefined;
  return <div className="min-w-0 space-y-2"><SubagentRuns>
    {({ message }) => <SubagentRun message={message} assignment={assignment} result={result} />}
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

/**
 * One tool call of the bot, drawn outside the text bubbles: what it does, its state, Approve /
 * Reject while it waits for approval, its command output while it runs, and its result folded away.
 */
function ToolCard({ part, title, summary, showState }: ToolCardProps) {
  const now = useNow(part.timing && part.timing.completedAt === undefined && part.status.type === "running" ? 1000 : undefined);
  const activity = useCommandActivity(part.toolCallId);
  const { name: target, arguments: inputText } = storedCallTarget({ name: part.toolName, arguments: part.argsText });
  const desktopCommand = target === USER_COMPUTER_COMMAND_TOOL;
  const screenInput = target === USER_COMPUTER_WINDOWS_TOOL || isUserComputerScreenAction(target);
  const outputRunning = activity?.status === "running" && !screenInput && !USER_COMPUTER_FILE_TOOLS.includes(target);
  const waitingOnComputer = (desktopCommand || screenInput) && activity?.status === "waiting" && part.result === undefined;
  const liveError = useLiveToolError(part);
  const { interrupts } = useRunState();
  const interrupt = part.approval ? interrupts.find((item) => item.id === part.approval?.id) : undefined;
  const expiresAt = interrupt?.expiresAt;
  const metadata = InterruptOriginSchema.safeParse((interrupt?.metadata as { ownbot?: unknown } | undefined)?.ownbot);
  const skillPreview = metadata.success ? metadata.data.skillPreview : undefined;
  const state = toolCardState({ ...part, liveError, expiresAt, now });
  const label = TOOL_CARD_STATE_LABELS[state];
  const duration = traceDuration(part.timing, state === "running", now);
  const canAnswer = state === "waiting" && part.approval !== undefined && part.approval.approved === undefined;
  const needsAttention = canAnswer || (part.messages?.some((message) => message.status?.type === "requires-action") ?? false);
  const [open, setOpen] = useState(needsAttention);
  const wasAnswerable = useRef(needsAttention);
  useEffect(() => {
    if (needsAttention && !wasAnswerable.current) setOpen(true);
    if (!needsAttention && wasAnswerable.current) setOpen(false);
    wasAnswerable.current = needsAttention;
  }, [needsAttention]);
  // A command that starts showing output opens its card; the person may close it.
  const wasRunning = useRef(outputRunning);
  useEffect(() => {
    if (outputRunning && !wasRunning.current) setOpen(true);
    wasRunning.current = outputRunning;
  }, [outputRunning]);
  const failed = state === "failed";
  const isWebSearch = target === "web_search";
  const result = part.result;
  const desktopFile = USER_COMPUTER_FILE_TOOLS.includes(target);
  const commandArgs = target === part.toolName ? part.args : part.args?.arguments;
  const command = desktopCommand ? textArg(commandArgs, "command") : undefined;
  const cwd = desktopCommand ? textArg(commandArgs, "cwd") ?? "~" : undefined;
  const desktopQuery = desktopFile ? textArg(commandArgs, "pattern") : undefined;
  const desktopPath = desktopFile ? textArg(commandArgs, "path") ?? (desktopQuery ? "~" : undefined) : undefined;
  const destination = target === "my_computer_move" ? textArg(commandArgs, "target") : undefined;
  const fileResult = USER_COMPUTER_TOOLS.includes(target) ? computerResult(result) : undefined;
  const windows = target === USER_COMPUTER_WINDOWS_TOOL ? UserComputerWindowsSchema.safeParse(fileResult?.windows).data : undefined;
  const controls = target === USER_COMPUTER_UI_TREE_TOOL ? UserComputerUiNodesSchema.safeParse(fileResult?.nodes).data : undefined;
  const screenSummary = controls ? `Read ${controls.length} app ${controls.length === 1 ? "control" : "controls"}`
    : screenInput ? screenActionSummary(fileResult) : undefined;
  const message = useAuiState((state) => state.message);
  const turn = useContext(TurnStepsContext)?.byMessage.get(message.id)?.turn;
  const screenRunActive = turn ? turn.running || turn.waiting : message.status?.type === "running";
  const screenEnded = fileResult?.screenOpened && activity?.status === "completed";
  const tookOver = screenEnded && activity?.chunks.some((chunk) => chunk.text === "user_took_over");
  const screenState = waitingOnComputer ? COMMAND_STATUS_LABELS.waiting
    : (tookOver || fileResult?.screenReason === "user_took_over") ? "You took over the screen"
    : fileResult?.screenReason === "denied" ? "Screen control denied"
    : fileResult?.screenState === "ended" || screenEnded || (fileResult?.screenOpened && !screenRunActive) ? "Screen control ended"
    : screenInput && (fileResult?.screenOpened || activity?.status === "running")
      ? "Screen control active" : undefined;
  const count = desktopQuery && typeof fileResult?.count === "number" ? fileResult.count : undefined;
  const diff = desktopFile && typeof fileResult?.diff === "string" ? fileResult.diff : undefined;
  const processId = desktopCommand || target === "my_computer_command_output" || target === "my_computer_command_stop"
    ? textArg(fileResult, "processId") ?? textArg(commandArgs, "processId") : undefined;
  const fileSize = fileResult?.bytes ?? fileResult?.sizeBytes;
  const transferred = desktopFile && activity?.status === "running"
    ? activity.chunks.map((chunk) => chunk.text).join("").trim().split("\n").at(-1) : undefined;
  const visualValidation = target === UI_SHOW_TOOL && ((storedToolError(part.artifact) ?? liveError) === "invalid_arguments"
    || (result && typeof result === "object" && "code" in result && result.code === "invalid_arguments"));
  const search = isWebSearch ? searchResult(part.result) : undefined;
  const resultText = result === undefined ? undefined : toolResultText(result);
  const resultCopy = controls ? controls.map(({ name, role }) => name ? `${name} (${role})` : role).join("\n")
    : diff ?? resultText;
  if (supersededStep(part, liveError)) return null;

  return (
    <TraceCollapsible
      open={open}
      onOpenChange={setOpen}
      role="group"
      aria-label={`${title}: ${label}`}
      data-tool={target}
      data-state={state}
      className="min-w-0 max-w-full text-sm"
    >
      <TraceCollapsibleTrigger aria-label={showState ? title : undefined} className="py-1">
        <TraceLine status={traceStatus(state)}>
          <TraceIcon>{outputRunning && state === "running" ? <IconLoader2 className="animate-spin" /> : STATE_ICONS[state]}</TraceIcon>
          <TraceTitle className={state === "running" ? "font-normal tool-line-running" : "font-normal"}>{title}</TraceTitle>
          {USER_COMPUTER_TOOLS.includes(target) && <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">on your computer</span>}
          {!waitingOnComputer && (showState || (state !== "running" && state !== "done" && state !== "waiting")) && <TraceDescription className="text-xs">{label}</TraceDescription>}
          {duration && <TraceDescription className="shrink-0 text-xs tabular-nums">{duration}</TraceDescription>}
        </TraceLine>
      </TraceCollapsibleTrigger>
      {desktopCommand && command && <div className="ml-6 min-w-0">
        <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-words rounded-md bg-accent px-2 py-1 font-mono text-xs">{redactCliOutput(command)}</pre>
        <p className="mt-1 break-all text-xs text-muted-foreground">Working directory <code>{redactCliOutput(cwd ?? "~")}</code></p>
        {waitingOnComputer && <p role="status" className="mt-1 text-xs text-muted-foreground">{COMMAND_STATUS_LABELS.waiting}</p>}
        {!open && activity?.exitCode != null && <p className="mt-1 text-xs text-muted-foreground">Exit code {activity.exitCode}</p>}
      </div>}
      {screenSummary && <p className="ml-6 text-xs text-muted-foreground">{screenSummary}</p>}
      {windows && (windows.length === 0
        ? <p className="ml-6 text-xs text-muted-foreground">No open windows</p>
        : <ul className="ml-6 list-inside list-disc break-words text-xs text-muted-foreground">
          {windows.slice(0, 5).map(({ id, title, app }) => <li key={id}><bdi>{title || app || "Untitled window"}</bdi></li>)}
          {windows.length > 5 && <li>{windows.length - 5} more</li>}
        </ul>)}
      {screenInput && screenState && <p role="status" className="ml-6 text-xs text-muted-foreground">
        {screenState}{screenState === "Screen control active" && fileResult?.screenReason === "user_takeover_unavailable" && " · Automatic takeover detection unavailable"}
      </p>}
      {processId && <p className="ml-6 break-all text-xs text-muted-foreground">
        {(fileResult?.background === true || fileResult?.running === true) && "Running in background · "}
        <code>{processId}</code>
      </p>}
      {desktopFile && <p className="ml-6 break-all text-xs text-muted-foreground">
        {desktopPath}
        {destination && <> → {destination}</>}
        {desktopQuery && <code className="ml-2">{desktopQuery}</code>}
        {count !== undefined && <span className="ml-2">{count.toLocaleString()} {target === "my_computer_search"
          ? count === 1 ? "match" : "matches"
          : count === 1 ? "file" : "files"}</span>}
        {typeof fileSize === "number" && <span className="ml-2">{fileSize.toLocaleString()} bytes</span>}
        {activity?.status === "running" && <span className="ml-2" role="status">
          {transferred && /^\d+$/.test(transferred) ? `${Number(transferred).toLocaleString()} bytes ${target === "my_computer_receive_file" ? "sent" : "received"}` : "Transferring…"}
        </span>}
      </p>}
      {failed && resultText !== undefined && !visualValidation && <p className="ml-6 truncate text-xs text-muted-foreground">{resultText.replace(/\s+/g, " ")}</p>}
      <TraceCollapsibleContent keepMounted className="ml-6 min-w-0 max-w-[42rem] pb-2">
      {skillPreview && <SkillPackageDetails {...skillPreview} />}
      {canAnswer && <ApprovalActions part={part} onAnswered={() => setOpen(false)} />}
      {part.messages !== undefined && part.messages.length > 0 && <SubagentRuns>{({ message }) => <LegacySubagentRun message={message} />}</SubagentRuns>}
      {summary && <p className="mt-1 break-words text-xs text-muted-foreground">{summary}</p>}
      {desktopCommand && command && <TraceField label="Input" value={redactCliOutput(command)} />}
      {!desktopCommand && !screenInput && !skillPreview && inputText && inputText !== "{}" && <><TraceField label="Input" value={inputText} /><pre className="mt-1 max-h-40 overflow-auto rounded-md bg-accent p-2 font-mono text-xs break-words whitespace-pre-wrap">{inputText}</pre></>}
      {activity && !desktopFile && !screenInput && !waitingOnComputer && <CommandOutput activity={activity} />}
      {resultText !== undefined && resultCopy !== undefined && <>
          <TraceField label={state === "done" ? "Result" : "Details"} copyLabel="Result" value={resultCopy} />
          {diff ? <pre aria-label="File diff" className="mt-1 max-h-52 overflow-auto whitespace-pre-wrap break-words rounded-md bg-accent p-2 font-mono text-xs">
            {diff.split("\n").map((line, index) => <span key={index} className={line.startsWith("+") ? "text-success"
              : line.startsWith("-") ? "text-destructive" : undefined}>{line}{"\n"}</span>)}
          </pre> : search ? (
            <>
            {search.answer && <p className="mt-1 whitespace-pre-wrap break-words text-xs">{search.answer}</p>}
            <ul className="mt-1 max-h-40 space-y-2 overflow-auto rounded-md bg-accent p-2 text-xs">
              {search.sources.map((hit, index) => <li key={`${hit.url}-${index}`} className="break-words">
                <a href={hit.url} target="_blank" rel="noopener noreferrer" className="font-medium underline">{hit.title}</a>
                <span className="block text-muted-foreground">{new URL(hit.url).hostname}{hit.snippet ? ` · ${hit.snippet}` : ""}</span>
              </li>)}
            </ul>
            </>
          ) : controls ? (
            <ul className="mt-1 max-h-40 space-y-1 overflow-auto break-words text-xs">
              {controls.map(({ element, name, role }) => <li key={element}>
                {name ? <>{name} <span className="text-muted-foreground">({role})</span></> : role}
              </li>)}
            </ul>
          ) : <div className="mt-1 max-h-80 overflow-auto border-l pl-3 text-xs [&_h1]:text-sm [&_h2]:text-xs [&_h3]:text-xs [&_h4]:text-xs [&_h1]:font-medium [&_h2]:font-medium [&_h3]:font-medium">
            <TextMessagePartProvider text={forDisplay(typeof result === "string" ? result : resultText)}>
              <MarkdownText smooth={false} images="link" />
            </TextMessagePartProvider>
          </div>}
      </>}
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

function TraceField({ label, value, copyLabel = label }: { label: string; value: string; copyLabel?: string }) {
  return <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
    <span>{label}</span><CodeBlockCopyButton label={copyLabel} value={value} />
  </div>;
}

function computerResult(value: unknown) {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return undefined; }
  }
  return value && typeof value === "object" ? value as {
    bytes?: number; sizeBytes?: number; count?: number; diff?: string; processId?: string; background?: boolean; running?: boolean;
    artifact?: unknown; screenAction?: string; screenCoordinates?: string; screenKeys?: string;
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

const FetchUrlCard: ToolCallMessagePartComponent = (part) => {
  const url = textArg(part.args, "url");
  return <ToolCard part={part} title={stepLabel(part.toolName, part.args)} summary={url ?? "Invalid URL"} showState />;
};

const StepCard: ToolCallMessagePartComponent = (part) => <ToolCard part={part} title={traceToolName(part)} showState />;

const CurrentTimeCard: ToolCallMessagePartComponent = (part) => {
  const timeZone = textArg(part.args, "timeZone");
  return <ToolCard part={part} title="Checked the time" summary={`Time zone: ${timeZone ?? "UTC"}`} />;
};

const RenameThreadCard: ToolCallMessagePartComponent = (part) => {
  const aui = useAui();
  const title = textArg(part.args, "title");
  const liveError = useLiveToolError(part);
  const done = toolCardState({ ...part, liveError, now: 0 }) === "done";
  // The chat list shows the new title once the rename ran while this card was on screen; a card
  // restored from history already has it.
  const wasDone = useRef(done);
  useEffect(() => {
    if (done && !wasDone.current) void aui.threads().reload();
    wasDone.current = done;
  }, [done, aui]);
  return <ToolCard part={part} title="Rename chat" summary={title ? `New title: “${title}”` : undefined} />;
};

const FallbackCard: ToolCallMessagePartComponent = (part) => {
  // A call through the catalog shows as the tool it runs, like a direct call of that tool.
  const target = storedCallTarget({ name: part.toolName, arguments: part.argsText });
  const { interrupts } = useRunState();
  const task = readTaskCreateResult(part);
  if (task) return <ChatTaskCard id={task.taskId} />;
  const approvalMetadata = interrupts.find((interrupt) => interrupt.id === part.approval?.id)?.metadata;
  // A visual that worked speaks for itself, as part of the answer; running and failed calls keep their step.
  if (isRichUiTool(target.name) && part.result !== undefined && !part.isError) return null;
  if (target.name === SECRET_REQUEST_TOOL) return <ToolCard part={part} title="Call an API with a saved key"
    summary={<span className="block max-h-40 overflow-auto whitespace-pre-wrap wrap-anywhere">{secretRequestSummary(target.arguments)}</span>} showState />;
  return <ToolCard part={part} title={traceToolName(part, approvalMetadata)} showState={STEP_LABEL_TOOLS.has(target.name)} />;
};

const ConnectorSearchCard: ToolCallMessagePartComponent = (part) => {
  const query = textArg(part.args, "query") ?? textArg(part.args, "group");
  return <ToolCard part={part} title="Search connector tools" summary={query} />;
};

const ConnectorLoadCard: ToolCallMessagePartComponent = (part) => {
  const id = textArg(part.args, "id");
  const mcp = id ? mcpToolLabel(id) : undefined;
  return <ToolCard part={part} title="Read tool details" summary={mcp ? `${mcp.server} · ${mcp.tool}` : id} />;
};

/** The tool-call renderers of MessagePrimitive.Parts: a labelled card per known tool, a plain one otherwise. */
export const toolCards = {
  by_name: {
    get_current_time: CurrentTimeCard,
    rename_thread: RenameThreadCard,
    fetch_url: FetchUrlCard,
    web_search: StepCard,
    run_command: StepCard,
    my_computer_screenshot: StepCard,
    my_computer_windows: StepCard,
    my_computer_activate_window: StepCard,
    my_computer_click: StepCard,
    my_computer_type: StepCard,
    my_computer_ui_tree: StepCard,
    my_computer_set_value: StepCard,
    my_computer_key: StepCard,
    my_computer_scroll: StepCard,
    my_computer_drag: StepCard,
    my_computer_move_pointer: StepCard,
    read_file: StepCard,
    list_files: StepCard,
    write_file: StepCard,
    [RUN_AGENT_TOOL]: StepCard,
    [PROVIDER_ACTIVITY_TOOL]: StepCard,
    [CONNECTORS_SEARCH_TOOL]: ConnectorSearchCard,
    [CONNECTORS_LOAD_TOOL]: ConnectorLoadCard,
  },
  Fallback: FallbackCard,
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

function partRowId(messageId: string, index: number) {
  return `${messageId}:part:${index}`;
}

function partBoundaryName(part: ThreadAssistantMessagePart | undefined): string | undefined {
  if (part?.type === "tool-call") return traceToolName(part);
  if (part?.type === "data") {
    if (part.name === A2UI_PART_NAME) return "Visual";
    if (part.name === PLAN_PART_NAME) return "Plan";
    return "Activity";
  }
}

export function ToolParts({ Text, omitPart }: { Text: TextMessagePartComponent; omitPart?: number | undefined }) {
  const layouts = useContext(TurnStepsContext);
  const message = useAuiState((state) => state.message);
  const threadId = useAuiState((state) => state.threadListItem.remoteId);
  const messages = useAuiState((state) => state.thread.messages);
  if (message.role !== "assistant") return null;

  const shared = layouts?.byMessage.get(message.id);
  const { turn, inline, groups, subagents } = shared
    ?? collectMessageSteps(newTurn(message), message, -1, threadId, layouts?.externalSubagents ?? true, omitPart);
  if (!shared) turn.running = message.status.type === "running";
  const components = { Text, Reasoning, tools: toolCards, data: visualParts };
  const groupAt = new Map(groups.filter((group) => group.steps.length > 0).map((group) => [group.anchorPart!, group]));
  const indices = [...new Set([...groupAt.keys(), ...inline])].sort((a, b) => a - b);
  const renderPart = (at: number, source: ThreadMessage = message, nested = false) => {
    const part = source.role === "assistant" ? source.content[at] : undefined;
    const name = partBoundaryName(part);
    const drawn = <MessagePrimitive.PartByIndex index={at}
      components={nested ? { tools: { Fallback: SubagentCards } } : components} />;
    return name ? <ToolRenderBoundary key={part?.type === "tool-call" ? part.toolCallId : at} name={name}>{drawn}</ToolRenderBoundary> : drawn;
  };
  const renderStep = ({ messageId, messageIndex, partIndex }: TurnStep) => {
    const key = `${messageId}:${partIndex}`;
    if (messageId === message.id) return <Arriving key={key}>{renderPart(partIndex)}</Arriving>;
    const source = messages?.[messageIndex];
    if (!source) return null;
    return <Arriving key={key}><MessageByIndexProvider index={messageIndex}>
      {renderPart(partIndex, source)}
    </MessageByIndexProvider></Arriving>;
  };

  return <>{indices.flatMap((index) => {
    const group = groupAt.get(index);
    const current = group === turn.group;
    const running = current && turn.running;
    const waiting = current && turn.waiting;
    const id = partRowId(message.id, index);
    return [
      group && <Arriving key={`group:${group.id}`} delay={layouts?.delays.get(group.id) ?? 0}>
        <TurnStepsDisclosure
          id={group.id}
          running={running}
          waiting={waiting}
          activityAvatar={shared && (running || waiting) ? layouts?.activityAvatar : undefined}
          startedAt={group.startedAt}
          endedAt={group.endedAt}
          title={group.title}
          interrupted={group.interrupted}
          preserveOpenOnFinish={!current}
          stepCount={group.toolCallIds.size > 0 ? group.toolCallIds.size + group.reasoningIds.size + group.anonymousReasoningCount : undefined}
        >
          {groupBrowserSteps(group.steps, (step) => step.browser, (step) => step.breakBefore).map((row) => {
            if (row.kind === "step") return renderStep(row.item);
            const { item: first } = row.steps[0]!;
            return <Arriving key={`browser:${first.messageId}:${first.partIndex}`}>
              <ToolRenderBoundary name="Browser activity">
                <BrowserActivity steps={row.steps.map(({ item, details }) => ({
                  id: `${item.messageId}:${item.partIndex}`, details, card: renderStep(item),
                }))} active={running || waiting} />
              </ToolRenderBoundary>
            </Arriving>;
          })}
        </TurnStepsDisclosure>
      </Arriving>,
      inline.includes(index) && (message.content[index]?.type === "text"
        ? <MessagePrimitive.PartByIndex key={id} index={index} components={components} />
        : <Arriving key={id} delay={layouts?.delays.get(id) ?? 0}>
            {renderPart(index, message, subagents.includes(index))}
          </Arriving>),
    ];
  })}</>;
}
