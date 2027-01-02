import type { ReasoningMessagePart, ToolCallMessagePart } from "@assistant-ui/react-native";
import {
  browserSummary, forDisplay, liveToolError, readTaskCreateResult, readToolApp, reasoningFlags, reasoningLine,
  toolLineContent, toolLineOutcome,
} from "@ownbot/client-core";
import type { AgUiInterrupt } from "@assistant-ui/react-ag-ui";
import {
  isRichUiTool, isUserComputerScreenAction, readA2uiActionLabel, redactCliOutput, splitVisualMarkers, storedCallTarget, stripVisualMarkers,
  USER_COMPUTER_COMMAND_TOOL, USER_COMPUTER_UI_TREE_TOOL, USER_COMPUTER_WINDOWS_TOOL, UserComputerUiNodesSchema,
} from "@ownbot/contracts";
import { lazy, memo, Suspense, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { Text } from "../shared/text";
import type { TranscriptViewport } from "../../lib/chat/viewport";
import { ToolAppCatalog } from "../../lib/chat/tool-app-catalog";
import { linkedInterrupt, pendingApproval, projectTranscript, type SurfacePart, type TranscriptPart, type TranscriptRow } from "../../lib/chat/transcript-parts";
import { createSurfaceForm, type SurfaceForm } from "../../lib/content/form-state";
import { selectableText } from "../../lib/content/selectable-text";
import { BotMarkdown } from "../content/markdown";
import { TextActions } from "../content/select-text";
import { copyText, openHttp } from "../content/primitives";
import { Attachments } from "./attachments";
import { PlanCard } from "./plan-card";
import { ReactionPills, useMessageMenu } from "./message-menu";
import { ChatTaskCard } from "../tasks/chat-task-card";
import { ToolLine } from "./tool-line";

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

type TraceContext = Pick<Props, "historical" | "interrupts" | "onApproval" | "threadId" | "reduceMotion">;
type Status = Extract<TranscriptPart, { kind: "trace" }>["step"]["status"];

function useApprovalClock(expiresAt: string | undefined) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!expiresAt) return;
    setNow(Date.now());
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, Date.parse(expiresAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [expiresAt]);
  return now;
}

function ToolStep({ part, status, trace }: { part: ToolCallMessagePart; status: Status; trace: TraceContext }) {
  const apps = useContext(ToolAppCatalog);
  const { historical, interrupts, onApproval, reduceMotion } = trace;
  const interrupt = linkedInterrupt(part, interrupts);
  const now = useApprovalClock(interrupt?.expiresAt);
  const id = historical ? undefined : pendingApproval(part, interrupts);
  const approval = part.approval ?? (id ? { id } : undefined);
  const outcome = toolLineOutcome({ ...part, approval, status, liveError: liveToolError(trace.threadId, part.toolCallId),
    expiresAt: interrupt?.expiresAt, now });
  const content = toolLineContent(part, interrupt?.metadata);
  const task = readTaskCreateResult(part);
  if (task) return <ChatTaskCard id={task.taskId} historical={historical} />;
  const target = storedCallTarget({ name: part.toolName, arguments: part.argsText });
  if (isRichUiTool(target.name) && outcome.state === "done" && !outcome.failed && !outcome.refused) return null;

  if (outcome.state === "waiting" && id && onApproval) return <View className="gap-2 rounded-lg border border-border p-3">
    <Text className="font-medium text-foreground">{content.label}</Text>
    {content.detail && <Text className="text-muted-foreground" numberOfLines={1}>{content.detail}</Text>}
    <Pressable accessibilityRole="link" onPress={() => onApproval(id)} className="self-start rounded px-2 py-2 active:bg-muted">
      <Text className="text-primary underline">Go to pending approval</Text>
    </Pressable>
  </View>;
  if (part.messages?.length) return part.messages.map((message) => {
    const metadata = message.metadata.custom.agui as { name?: unknown; description?: unknown; result?: unknown } | undefined;
    const name = typeof metadata?.name === "string" ? metadata.name.replace(/[_-]+/g, " ").trim() : "";
    const label = name ? name[0]!.toUpperCase() + name.slice(1) : "Subagent";
    const assignment = content.detail ?? (typeof metadata?.description === "string" ? metadata.description : undefined);
    const row = projectTranscript([message], trace.threadId, interrupts)[0]!;
    const childResult = typeof metadata?.result === "string" ? metadata.result
      : part.messages?.length === 1 ? outcome.result : undefined;
    return <ToolLine key={message.id} label={label} detail={assignment?.split(/\r?\n/, 1)[0]}
      icon="robot" running={message.status?.type === "running"} failed={message.status?.type === "incomplete" && message.status.reason === "error"}
      reveal={!historical && subagentNeedsApproval(message, interrupts)} reduceMotion={reduceMotion} runningToolIds={[part.toolCallId]}>
      {assignment && <Text className="text-sm text-muted-foreground">{assignment}</Text>}
      {row.plan && <PlanCard plan={row.plan} />}
      {row.parts.map((entry) => entry.kind === "text"
        ? <TextActions key={entry.index} text={entry.text}><BotMarkdown text={entry.text} /></TextActions>
        : <TracePart key={entry.index} entry={entry} trace={trace} />)}
      {childResult && !row.parts.some((entry) => entry.kind === "text" && entry.text.trim().startsWith(childResult.trim())) &&
        <ResultField result={childResult} />}
    </ToolLine>;
  });

  const desktopCommand = target.name === USER_COMPUTER_COMMAND_TOOL;
  const screenInput = target.name === USER_COMPUTER_WINDOWS_TOOL || isUserComputerScreenAction(target.name);
  const input = target.arguments && target.arguments !== "{}" && !screenInput
    ? desktopCommand ? redactCliOutput(target.arguments) : target.arguments : undefined;
  const result = outcome.result;
  const controls = target.name === USER_COMPUTER_UI_TREE_TOOL ? controlRows(result) : undefined;
  return <ToolLine {...content} {...outcome} logo={readToolApp(part, apps)?.logo} testID={`tool-${part.toolCallId}`} reduceMotion={reduceMotion} runningToolIds={[part.toolCallId]}>
    {input || result !== undefined ? <>
      {input && <TraceField label="Input" value={input}>
        <Text selectable className="rounded-lg bg-muted p-2 font-mono text-sm text-foreground">{input}</Text>
      </TraceField>}
      {controls ? <TraceField label="Result" value={controls.map(({ label }) => label).join("\n")}>
        {controls.map(({ element, label }) => <Text selectable key={element} className="text-foreground">{label}</Text>)}
      </TraceField> : result !== undefined && <ResultField result={result} />}
    </> : undefined}
  </ToolLine>;
}

function ResultField({ result }: { result: string }) {
  return <TraceField label="Result" value={result}>
    <TextActions text={result} title="Result"><BotMarkdown text={forDisplay(result)} /></TextActions>
  </TraceField>;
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

function ReasoningStep({ part, status, trace }: { part: ReasoningMessagePart; status: Status; trace: TraceContext }) {
  const { interrupted, truncated } = reasoningFlags(part, trace.threadId);
  const { label, running } = reasoningLine(part, status, interrupted);
  return <ToolLine label={label} icon="brain" running={running} reduceMotion={trace.reduceMotion}>
    <TextActions text={part.text} title="Thinking"><BotMarkdown text={part.text} streaming={running} /></TextActions>
    {truncated && <Text className="text-xs text-muted-foreground">truncated</Text>}
  </ToolLine>;
}

type ChildMessage = NonNullable<ToolCallMessagePart["messages"]>[number];

function subagentNeedsApproval(message: ChildMessage, interrupts: readonly AgUiInterrupt[]): boolean {
  return message.status?.type === "requires-action" || message.content.some((child) => child.type === "tool-call" &&
    (pendingApproval(child, interrupts) || child.messages?.some((nested) => subagentNeedsApproval(nested, interrupts))));
}

function TracePart({ entry, trace }: { entry: Exclude<TranscriptPart, { kind: "text" }>; trace: TraceContext }) {
  function renderStep({ part, id, status }: Extract<TranscriptPart, { kind: "trace" }>["step"]) {
    return part.type === "reasoning" ? <ReasoningStep key={id} part={part} status={status} trace={trace} />
      : <ToolStep key={id} part={part} status={status} trace={trace} />;
  }
  if (entry.kind === "trace") return renderStep(entry.step);
  const active = entry.steps.some(({ item }) => item.status.type === "running");
  const { label, detail, running } = browserSummary(entry.steps.map(({ details }) => details), active);
  const runningToolIds = entry.steps.flatMap(({ item, details }) =>
    details.pending && item.status.type === "running" && item.part.type === "tool-call" ? [item.part.toolCallId] : []);
  return <ToolLine label={label} detail={detail ? `· ${detail}` : undefined} icon="world" running={running}
    reduceMotion={trace.reduceMotion} runningToolIds={runningToolIds}>
    {entry.steps.map(({ item, details: { href, title } }) => <View key={item.id}>
      {renderStep(item)}
      {href && <Text accessibilityRole="link" className="text-primary underline" onPress={() => openHttp(href)}>{title ?? href}</Text>}
    </View>)}
  </ToolLine>;
}

export const MessageRow = memo(function MessageRow({ row, forms, viewport, threadId, reduceMotion, historical, interrupts, onApproval }: Props) {
  const { message, attachments, surfaces, parts, plan } = row;
  const paragraphs = useMemo(() => message.content.flatMap((part) => {
    if (part.type !== "text" || !part.text) return [];
    return [message.role === "user" ? readA2uiActionLabel(part.text) ?? part.text : part.text];
  }), [message.content, message.role]);
  const openMenu = useMessageMenu();
  const showMenu = useCallback(() => {
    const text = stripVisualMarkers(paragraphs.join("\n\n"));
    openMenu(message.id, text, message.role === "user" ? text : selectableText(text));
  }, [message.id, message.role, openMenu, paragraphs]);
  if (message.role === "system" || (!plan && !parts.length && !surfaces.length && !attachments.length)) return null;
  const user = message.role === "user";
  const streaming = message.role === "assistant" && message.status.type === "running";
  const placed = new Map(surfaces.filter((surface) => surface.placed).map((surface) => [surface.id.toLowerCase(), surface]));
  const timeline = [
    ...parts,
    ...surfaces.filter((surface) => !surface.placed && !historical).map((surface) => ({
      kind: "surface" as const, index: surface.index, surface,
    })),
  ].sort((a, b) => a.index - b.index);
  const visual = (surface: SurfacePart) => <MessageSurfaces key={surface.id} surfaces={[surface]} forms={forms}
    viewport={viewport} threadId={threadId} messageId={message.id} />;
  return <View testID={`message-${message.id}`} className={user ? "my-1.5 max-w-[82%] gap-2 self-end rounded-3xl rounded-br-lg border border-border bg-card px-4 py-2.5" : "gap-2 py-2"}>
    {plan && <PlanCard plan={plan} />}
    {user ? paragraphs.map((text, index) => <Text key={index} onLongPress={showMenu} accessibilityActions={menuActions}
      onAccessibilityAction={showMenu} className="text-base text-foreground">{text}</Text>)
      : timeline.flatMap((entry) => {
        if (entry.kind === "surface") return [visual(entry.surface)];
        if (entry.kind !== "text") return [<TracePart
          key={entry.kind === "trace" ? entry.step.id : entry.steps[0]!.item.id}
          entry={entry} trace={{ threadId, interrupts, historical, onApproval, reduceMotion }} />];
        return splitVisualMarkers(entry.text, { streaming }).map((piece, at) => {
          if (piece.kind === "visual") {
            const surface = placed.get(piece.surfaceId);
            return surface && surface.index === entry.index && !historical ? visual(surface) : null;
          }
          return <Pressable key={`${entry.index}-${at}`} accessible={false} onLongPress={showMenu}>
            <BotMarkdown text={piece.text} streaming={streaming} animate={streaming && !reduceMotion} />
          </Pressable>;
        });
      })}
    {attachments.length > 0 && <Attachments files={attachments} />}
    <ReactionPills messageId={message.id} />
  </View>;
});
