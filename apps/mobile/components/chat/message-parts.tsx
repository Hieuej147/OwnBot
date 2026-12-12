import type { ToolCallMessagePart } from "@assistant-ui/react-native";
import { readA2uiActionLabel, stepLabel } from "@ownbot/contracts";
import { lazy, memo, Suspense, useCallback, useMemo, useSyncExternalStore } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useTheme } from "../../lib/appearance/theme";
import type { TranscriptViewport } from "../../lib/chat/viewport";
import type { SurfacePart, TranscriptRow } from "../../lib/chat/transcript-parts";
import { createSurfaceForm, type SurfaceForm } from "../../lib/content/form-state";
import { BotMarkdown } from "../content/markdown";
import { copyText, Disclosure } from "../content/primitives";
import { Icon } from "../shared/icon";

const SurfaceSlot = lazy(async () => ({ default: (await import("../content/a2ui-surface")).SurfaceSlot }));

function labelFor(part: ToolCallMessagePart) {
  const label = stepLabel(part.toolName, part.args);
  return label === "Working…" ? part.toolName.replace(/[_-]+/g, " ") : label;
}

function formatSize(bytes: number) {
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

const copyActions = [{ name: "copy", label: "Copy message" }];
type FormCache = Map<string, SurfaceForm>;
type Props = {
  row: TranscriptRow;
  forms: FormCache;
  viewport: TranscriptViewport;
  threadId: string;
  reduceMotion: boolean;
};

function MessageSurfaces({ surfaces, forms, viewport, threadId, messageId }: Omit<Props, "row" | "reduceMotion"> & {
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

function ToolStep({ part }: { part: ToolCallMessagePart }) {
  const theme = useTheme();
  const status = part.approval?.resolution === "expired" ? "Expired"
    : part.approval?.resolution === "cancelled" ? "Cancelled"
    : part.approval?.approved === false ? "Denied"
    : part.isError ? "Failed" : part.result !== undefined ? "Done" : undefined;
  return <View style={{ gap: 4 }}>
    <Text style={{ color: theme.secondary }}>{labelFor(part)}{status ? ` · ${status}` : ""}</Text>
    {part.messages?.map((message) => <View key={message.id} style={styles.nested}>
      {message.content.map((child, index) => child.type === "tool-call" ? <ToolStep key={child.toolCallId} part={child} />
        : child.type === "text" && child.text ? <BotMarkdown key={index} text={child.text} copyMessage={() => copyText(child.text)} /> : null)}
    </View>)}
  </View>;
}

export const MessageRow = memo(function MessageRow({ row, forms, viewport, threadId, reduceMotion }: Props) {
  const theme = useTheme();
  const { message, attachments, surfaces, steps } = row;
  const paragraphs = useMemo(() => message.content.flatMap((part) => {
    if (part.type !== "text" || !part.text) return [];
    return [message.role === "user" ? readA2uiActionLabel(part.text) ?? part.text : part.text];
  }), [message.content, message.role]);
  const copyMessage = useCallback(() => copyText(paragraphs.join("\n\n")), [paragraphs]);
  if (message.role === "system" || (!paragraphs.length && !steps.length && !surfaces.length && !attachments.length)) return null;
  const user = message.role === "user";
  const animate = !reduceMotion && message.role === "assistant" && message.status.type === "running";
  return <View testID={`message-${message.id}`} style={[styles.row, user && [styles.bubble, { backgroundColor: theme.muted }]]}>
    {steps.length > 0 && <Disclosure label={steps.length === 1 ? labelFor(steps[0]!) : `${steps.length} tool steps · ${labelFor(steps.at(-1)!)}`}>
      <View style={[styles.stepList, { borderColor: theme.border }]}>
        {steps.map((part) => <ToolStep key={part.toolCallId} part={part} />)}
      </View>
    </Disclosure>}
    {user ? paragraphs.map((text, index) => <Text key={index} selectable onLongPress={copyMessage} accessibilityActions={copyActions}
      onAccessibilityAction={copyMessage} style={[styles.message, { color: theme.text }]}>{text}</Text>)
      : paragraphs.map((text, index) => <Pressable key={index} accessible={false} onLongPress={copyMessage}>
        <BotMarkdown text={text} copyMessage={copyMessage} animate={animate} />
      </Pressable>)}
    {surfaces.length > 0 && <MessageSurfaces surfaces={surfaces} forms={forms} viewport={viewport} threadId={threadId}
      messageId={message.id} />}
    {attachments.map((file) => <View key={file.artifactId} style={styles.attachment}>
      <Icon name="file" color={theme.secondary} size={18} />
      <Text selectable style={{ color: theme.secondary, flexShrink: 1 }}>{file.name} · {formatSize(file.sizeBytes)}</Text>
    </View>)}
  </View>;
});

const styles = StyleSheet.create({
  row: { paddingVertical: 8, gap: 8 },
  bubble: { alignSelf: "flex-end", maxWidth: "82%", borderRadius: 16, paddingHorizontal: 14, marginVertical: 6 },
  message: { fontSize: 16, lineHeight: 24 },
  stepList: { gap: 8, paddingLeft: 12, borderLeftWidth: 1, marginLeft: 7, paddingVertical: 5 },
  nested: { paddingLeft: 12, gap: 5 },
  attachment: { flexDirection: "row", alignItems: "center", gap: 6 },
});
