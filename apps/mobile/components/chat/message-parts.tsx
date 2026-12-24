import type { ToolCallMessagePart } from "@assistant-ui/react-native";
import { readTaskCreateResult } from "@ownbot/client-core";
import { readA2uiActionLabel, splitVisualMarkers, stepLabel, stripVisualMarkers } from "@ownbot/contracts";
import { lazy, memo, Suspense, useCallback, useMemo, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import type { TranscriptViewport } from "../../lib/chat/viewport";
import type { SurfacePart, TranscriptRow } from "../../lib/chat/transcript-parts";
import { createSurfaceForm, type SurfaceForm } from "../../lib/content/form-state";
import { BotMarkdown } from "../content/markdown";
import { copyText, Disclosure } from "../content/primitives";
import { Attachments } from "./attachments";
import { PlanCard } from "./plan-card";
import { ReactionPills, useMessageMenu } from "./message-menu";
import { ChatTaskCard } from "../tasks/chat-task-card";

const SurfaceSlot = lazy(async () => ({ default: (await import("../content/a2ui-surface")).SurfaceSlot }));

function labelFor(part: ToolCallMessagePart) {
  const label = stepLabel(part.toolName, part.args);
  return label === "Working…" ? part.toolName.replace(/[_-]+/g, " ") : label;
}

const menuActions = [{ name: "longpress", label: "Message options" }];
type FormCache = Map<string, SurfaceForm>;
type Props = {
  row: TranscriptRow;
  forms: FormCache;
  viewport: TranscriptViewport;
  threadId: string;
  reduceMotion: boolean;
  historical?: boolean;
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

function ToolStep({ part, historical }: { part: ToolCallMessagePart; historical?: boolean }) {
  const task = readTaskCreateResult(part);
  if (task) return <ChatTaskCard id={task.taskId} historical={historical} />;
  const status = part.approval?.resolution === "expired" ? "Expired"
    : part.approval?.resolution === "cancelled" ? "Cancelled"
    : part.approval?.approved === false ? "Denied"
    : part.isError ? "Failed" : part.result !== undefined ? "Done" : undefined;
  return <View className="gap-1">
    <Text className="text-muted-foreground">{labelFor(part)}{status ? ` · ${status}` : ""}</Text>
    {part.messages?.map((message) => <View key={message.id} className="gap-1.5 pl-3">
      {message.content.map((child, index) => child.type === "tool-call" ? <ToolStep key={child.toolCallId} part={child} historical={historical} />
        : child.type === "text" && child.text ? <BotMarkdown key={index} text={child.text} copyMessage={() => copyText(child.text)} /> : null)}
    </View>)}
  </View>;
}

export const MessageRow = memo(function MessageRow({ row, forms, viewport, threadId, reduceMotion, historical }: Props) {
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
    {steps.length > 0 && <Disclosure label={steps.length === 1 ? labelFor(steps[0]!) : `${steps.length} tool steps · ${labelFor(steps.at(-1)!)}`}>
      <View className="ml-1.75 gap-2 border-l border-border py-1.5 pl-3">
        {steps.map((part) => <ToolStep key={part.toolCallId} part={part} historical={historical} />)}
      </View>
    </Disclosure>}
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
