import type { ReasoningMessagePart, ToolCallMessagePart } from "@assistant-ui/react-native";
import {
  browserStepDetails, browserSummary, forDisplay, groupBrowserSteps, liveToolError, readTaskCreateResult, reasoningFlags,
  toolCardState, TOOL_CARD_STATE_LABELS, toolResultText, traceDuration, traceToolName,
} from "@ownbot/client-core";
import type { AgUiInterrupt } from "@assistant-ui/react-ag-ui";
import {
  InterruptOriginSchema, isUserComputerScreenAction, readA2uiActionLabel, redactCliOutput, splitVisualMarkers, storedCallTarget, stripVisualMarkers,
  USER_COMPUTER_COMMAND_TOOL, USER_COMPUTER_UI_TREE_TOOL, USER_COMPUTER_WINDOWS_TOOL, UserComputerUiNodesSchema,
} from "@ownbot/contracts";
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { TranscriptViewport } from "../../lib/chat/viewport";
import type { SurfacePart, TranscriptRow, TranscriptStep } from "../../lib/chat/transcript-parts";
import { createSurfaceForm, type SurfaceForm } from "../../lib/content/form-state";
import { BotMarkdown } from "../content/markdown";
import { copyText, Disclosure, openHttp } from "../content/primitives";
import { Attachments } from "./attachments";
import { PlanCard } from "./plan-card";
import { ReactionPills, useMessageMenu } from "./message-menu";
import { ChatTaskCard } from "../tasks/chat-task-card";

const SurfaceSlot = lazy(async () => ({ default: (await import("../content/a2ui-surface")).SurfaceSlot }));

const menuActions = [{ name: "longpress", label: "Message options" }];
type FormCache = Map<string, SurfaceForm>;
type Props = {
  row: TranscriptRow;
  forms: FormCache;
  viewport: TranscriptViewport;
  threadId: string;
  reduceMotion: boolean;
  historical?: boolean;
  interrupts: readonly AgUiInterrupt[];
  onApproval?: ((id: string) => void) | undefined;
};

function MessageSurfaces({ surfaces, forms, viewport, threadId, messageId }: Pick<Props, "forms" | "viewport" | "threadId"> & {
  surfaces: readonly SurfacePart[];
  messageId: string;
}) {
  const subscribe = useCallback((notify: () => void) => viewport.subscribe(messageId, notify), [viewport, messageId]);
  const getSnapshot = useCallback(() => viewport.isNear(messageId), [viewport, messageId]);
  const near = useSyncExternalStore(subscribe, getSnapshot);
  return surfaces.map(({ id, data }) => <Visual key={id} id={id} data={data} forms={forms} threadId={threadId} near={near} />);
}

function Visual({ id, forms, ...props }: { id: string; forms: FormCache; data: unknown; threadId: string; near: boolean }) {
  const form = useMemo(() => {
    const saved = forms.get(id) ?? createSurfaceForm();
    forms.set(id, saved);
    return saved;
  }, [forms, id]);
  return <Suspense fallback={null}><SurfaceSlot {...props} form={form} /></Suspense>;
}

type TraceContext = Pick<Props, "historical" | "interrupts" | "onApproval" | "threadId">;
type Status = TranscriptStep["status"];

function useTraceClock(active: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    const tick = () => setNow(Date.now());
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function linkedInterrupt(part: ToolCallMessagePart, interrupts: readonly AgUiInterrupt[]) {
  return interrupts.find((item) => item.id === part.approval?.id || item.toolCallId === part.toolCallId ||
    InterruptOriginSchema.safeParse(item.metadata?.ownbot).data?.toolCallId === part.toolCallId);
}

function pendingApproval(part: ToolCallMessagePart, interrupts: readonly AgUiInterrupt[]) {
  if (part.approval?.resolution || part.approval?.approved !== undefined || part.result !== undefined && !part.isPreliminary) return;
  const interrupt = linkedInterrupt(part, interrupts);
  return interrupt?.id ?? part.approval?.id;
}

function ToolStep({ part, status, trace }: { part: ToolCallMessagePart; status: Status; trace: TraceContext }) {
  const { historical, interrupts, onApproval } = trace;
  const interrupt = linkedInterrupt(part, interrupts);
  const now = useTraceClock(status.type === "running" && part.timing?.completedAt === undefined && part.timing !== undefined ||
    interrupt?.expiresAt !== undefined);
  const id = historical ? undefined : pendingApproval(part, interrupts);
  const approval = part.approval ?? (id ? { id } : undefined);
  const state = toolCardState({ ...part, approval, status, liveError: liveToolError(trace.threadId, part.toolCallId), expiresAt: interrupt?.expiresAt, now });
  const duration = traceDuration(part.timing, state === "running", now);
  const task = readTaskCreateResult(part);
  if (task) return <ChatTaskCard id={task.taskId} historical={historical} />;
  const target = storedCallTarget({ name: part.toolName, arguments: part.argsText });
  const desktopCommand = target.name === USER_COMPUTER_COMMAND_TOOL;
  const screenInput = target.name === USER_COMPUTER_WINDOWS_TOOL || isUserComputerScreenAction(target.name);
  const input = screenInput ? undefined : desktopCommand ? redactCliOutput(target.arguments) : target.arguments;
  const result = part.result === undefined ? undefined : toolResultText(part.result);
  const controls = target.name === USER_COMPUTER_UI_TREE_TOOL ? controlRows(result) : undefined;
  const title = traceToolName(part, interrupt?.metadata);
  return <View className="gap-1">
    <Disclosure label={`${title} · ${TOOL_CARD_STATE_LABELS[state]}${duration ? ` · ${duration}` : ""}`}
      leading={state === "running" ? <ActivityIndicator size="small" /> : undefined}>
      <View className="gap-2 pl-4">
        {input && <TraceField label="Input" value={input}>
          <Text selectable className="rounded-lg bg-muted p-2 font-mono text-sm text-foreground">{input}</Text>
        </TraceField>}
        {controls ? <TraceField label="Result" value={controls.map(({ label }) => label).join("\n")}>
          {controls.map(({ element, label }) => <Text selectable key={element} className="text-foreground">{label}</Text>)}
        </TraceField> : result !== undefined && (target.name !== USER_COMPUTER_UI_TREE_TOOL || state === "failed") && <TraceField label="Result" value={result}>
          <BotMarkdown text={forDisplay(typeof part.result === "string" ? part.result : result)} copyMessage={() => copyText(result)} menuLabel="Copy result" />
        </TraceField>}
      </View>
    </Disclosure>
    {part.messages?.map((message) => <View key={message.id} className="gap-1.5 pl-3">
      {message.content.map((child, index) => child.type === "tool-call" && message.role === "assistant"
        ? <ToolStep key={child.toolCallId} part={child} status={message.status} trace={trace} />
        : child.type === "reasoning" && message.role === "assistant"
          ? <ReasoningStep key={child.id ?? index} part={child} status={message.status} threadId={trace.threadId} />
          : child.type === "text" && child.text ? <BotMarkdown key={index} text={child.text} copyMessage={() => copyText(child.text)} /> : null)}
    </View>)}
    {state === "waiting" && id && onApproval && <Pressable accessibilityRole="link" onPress={() => onApproval(id)}
      className="self-start rounded px-2 py-2 active:bg-muted">
      <Text className="text-primary underline">Go to pending approval</Text>
    </Pressable>}
  </View>;
}

function controlRows(result: string | undefined) {
  if (!result) return;
  try {
    const data = JSON.parse(result) as { nodes?: unknown } | null;
    return UserComputerUiNodesSchema.safeParse(data?.nodes).data?.map(({ element, name, role }) => ({
      element, label: name ? `${name} (${role})` : role,
    }));
  } catch { return; }
}

function TraceField({ label, value, children }: { label: string; value: string; children: ReactNode }) {
  return <View>
    <View className="flex-row items-center justify-between">
      <Text className="text-sm text-muted-foreground">{label}</Text>
      <Pressable accessibilityRole="button" onPress={() => copyText(value)} className="px-3 py-3 active:opacity-70">
        <Text className="text-sm text-primary">Copy {label.toLowerCase()}</Text>
      </Pressable>
    </View>
    {children}
  </View>;
}

function ReasoningStep({ part, status, threadId }: { part: ReasoningMessagePart; status: Status; threadId: string }) {
  const { interrupted, truncated } = reasoningFlags(part, threadId);
  const running = status.type === "running" && part.timing?.completedAt === undefined && !interrupted;
  const now = useTraceClock(running && part.timing !== undefined);
  const duration = traceDuration(part.timing, running, now);
  const label = running ? "Thinking…" : interrupted ? "Stopped thinking" : duration ? `Thought for ${duration}` : "Thought";
  return <Disclosure label={label}>
    <BotMarkdown text={part.text} copyMessage={() => copyText(part.text)} streaming={running} />
    {truncated && <Text className="text-xs text-muted-foreground">truncated</Text>}
  </Disclosure>;
}

function needsApproval(part: ToolCallMessagePart, interrupts: readonly AgUiInterrupt[]): boolean {
  return Boolean(pendingApproval(part, interrupts) || part.messages?.some((message) =>
    message.content.some((child) => child.type === "tool-call" && needsApproval(child, interrupts))));
}

function MessageSteps({ steps, trace }: { steps: readonly TranscriptStep[]; trace: TraceContext }) {
  const inline = new Set(steps.filter(({ part }) => part.type === "tool-call" && needsApproval(part, trace.interrupts)));
  const groups = groupBrowserSteps(steps, (step) => step.part.type === "tool-call" && !inline.has(step)
    ? browserStepDetails(step.part, liveToolError(trace.threadId, step.part.toolCallId)) : undefined, (step) => step.breakBefore);
  const renderStep = ({ part, id, status }: TranscriptStep) => part.type === "reasoning"
    ? <ReasoningStep key={id} part={part} status={status} threadId={trace.threadId} />
    : <ToolStep key={id} part={part} status={status} trace={trace} />;
  return <>
    {steps.length > inline.size && <Disclosure label={`${steps.length} ${steps.length === 1 ? "step" : "steps"}`}>
      <View className="ml-2 gap-2 border-l border-border py-1.5 pl-3">
        {groups.map((group) => {
          if (group.kind === "step") return inline.has(group.item) ? null : renderStep(group.item);
          const active = group.steps.some(({ item }) => item.status.type === "running" || item.status.type === "requires-action");
          const { label, detail, running } = browserSummary(group.steps.map(({ details }) => details), active);
          return <Disclosure key={group.steps[0]!.item.id} label={detail ? `${label} · ${detail}` : label}
            leading={running ? <ActivityIndicator size="small" /> : undefined}>
            <View className="gap-2 pl-3">
              {group.steps.map(({ item, details: step }) => {
                const { href } = step;
                return <View key={item.id} className="gap-1">
                  <Text className="text-sm text-muted-foreground">{step.label}{step.pending ? ` · ${active ? "In progress" : "Not completed"}` : ""}</Text>
                  {href && <Text accessibilityRole="link" className="text-primary underline" onPress={() => openHttp(href)}>
                    {step.title ?? href}
                  </Text>}
                  {step.failed && <Text className="text-sm text-destructive">{step.reason ?? "This step could not be completed."}</Text>}
                  {renderStep(item)}
                </View>;
              })}
            </View>
          </Disclosure>;
        })}
      </View>
    </Disclosure>}
    {[...inline].map(renderStep)}
  </>;
}

export const MessageRow = memo(function MessageRow({ row, forms, viewport, threadId, reduceMotion, historical, interrupts, onApproval }: Props) {
  const { message, attachments, surfaces, steps, plan, tasks } = row;
  const paragraphs = useMemo(() => message.content.flatMap((part) => {
    if (part.type !== "text" || !part.text) return [];
    return [message.role === "user" ? readA2uiActionLabel(part.text) ?? part.text : part.text];
  }), [message.content, message.role]);
  const openMenu = useMessageMenu();
  const showMenu = useCallback(() => openMenu(message.id, stripVisualMarkers(paragraphs.join("\n\n"))), [message.id, openMenu, paragraphs]);
  if (message.role === "system" || (!plan && !paragraphs.length && !steps.length && !surfaces.length && !attachments.length && !tasks.length)) return null;
  const user = message.role === "user";
  const streaming = message.role === "assistant" && message.status.type === "running";
  const placed = new Map(surfaces.filter((surface) => surface.placed).map((surface) => [surface.id.toLowerCase(), surface]));
  const loose = placed.size ? surfaces.filter((surface) => !surface.placed) : surfaces;
  return <View testID={`message-${message.id}`} className={user ? "my-1.5 max-w-[82%] gap-2 self-end rounded-3xl rounded-br-lg border border-border bg-card px-4 py-2.5" : "gap-2 py-2"}>
    {plan && <PlanCard plan={plan} />}
    {tasks.map(({ callId, id }) => <ChatTaskCard key={callId} id={id} historical={historical} />)}
    {steps.length > 0 && <MessageSteps steps={steps} trace={{ threadId, interrupts, ...(historical ? { historical } : {}), onApproval }} />}
    {user ? paragraphs.map((text, index) => <Text key={index} onLongPress={showMenu} accessibilityActions={menuActions}
      onAccessibilityAction={showMenu} className="text-base text-foreground">{text}</Text>)
      : paragraphs.flatMap((text, index) => splitVisualMarkers(text, { streaming }).map((piece, at) => {
        // A visual the bot placed sits between the parts of its answer.
        if (piece.kind === "visual") {
          const surface = placed.get(piece.surfaceId);
          return surface && !historical ? <MessageSurfaces key={`${index}-${piece.surfaceId}`} surfaces={[surface]} forms={forms}
            viewport={viewport} threadId={threadId} messageId={message.id} /> : null;
        }
        return <Pressable key={`${index}-${at}`} accessible={false} onLongPress={showMenu}>
          <BotMarkdown text={piece.text} copyMessage={showMenu} menuLabel="Message options" streaming={streaming} animate={streaming && !reduceMotion} />
        </Pressable>;
      }))}
    {!historical && loose.length > 0 && <MessageSurfaces surfaces={loose} forms={forms} viewport={viewport} threadId={threadId}
      messageId={message.id} />}
    {attachments.length > 0 && <Attachments files={attachments} />}
    <ReactionPills messageId={message.id} />
  </View>;
});
