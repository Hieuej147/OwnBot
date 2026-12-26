import { ActionBarPrimitive, MessagePrimitive, TextMessagePartProvider, useAuiState, type TextMessagePartComponent } from "@assistant-ui/react";
import { IconCheck, IconClick, IconCopy, IconMicrophone, IconPlayerStop, IconVolume } from "@tabler/icons-react";
import { readA2uiActionLabel, splitVisualMarkers, stripVisualMarkers, type Attachment, type BotMessageView, type TeachDraftCard } from "@ownbot/contracts";
import { Button } from "../ui/button";
import { cn } from "../../lib/utils";
import ReactionPicker from "../reactions/reaction-picker";
import { useActionBarCopy } from "@assistant-ui/core/react";
import ReactionPills from "../reactions/reaction-pills";
import BotMessageMarker from "./bot-message-marker";
import MarkdownText from "./markdown-text";
import { PlacedVisual } from "./placed-visual";
import { ToolParts, useMessageActions, useHiddenAssistantMessage } from "./tool-card";
import { readChannelTaskPacket } from "../../lib/channels/channel-packet";
import FileChips from "./file-chips";
import MemoryChanges from "./memory-changes";
import { DraftSkillCard } from "./teach-draft-card";
import { TURN_ANCHOR_ATTRIBUTE } from "./turn-anchor";

/** Shown on hover and on keyboard focus; always shown where there is no hover (touch). */
const REVEAL_ON_INTERACTION =
  "opacity-0 transition-opacity group-hover/message:opacity-100 group-focus-within/message:opacity-100 has-data-popup-open:opacity-100 pointer-coarse:opacity-100";

// A visual marker means nothing outside the chat, so copied text leaves it out. The Copy primitive takes no copy
// function, so its hook is used directly.
const copyAnswer = (text: string) => navigator.clipboard.writeText(stripVisualMarkers(text));

function CopyButton() {
  const { copy, disabled, isCopied } = useActionBarCopy({ copyToClipboard: copyAnswer });
  return (
    <Button variant="ghost" size="icon" aria-label="Copy message" className="group/copy size-7" disabled={disabled} onClick={copy}
      data-copied={isCopied ? "true" : undefined}>
      <IconCopy className="group-data-copied/copy:hidden" />
      <IconCheck className="hidden group-data-copied/copy:block" />
    </Button>
  );
}

function ReadAloudButton() {
  const speaking = useAuiState((state) => state.message.speech !== undefined);
  return speaking
    ? <ActionBarPrimitive.StopSpeaking asChild><Button variant="ghost" size="icon" aria-label="Stop reading" className="size-7"><IconPlayerStop /></Button></ActionBarPrimitive.StopSpeaking>
    : <ActionBarPrimitive.Speak asChild><Button variant="ghost" size="icon" aria-label="Read aloud" className="size-7"><IconVolume /></Button></ActionBarPrimitive.Speak>;
}

const TEXT = "min-w-0 text-sm leading-relaxed break-words";
const BotSenderText = () => <MarkdownText smooth={false} images="link" interactiveTables />;

/** A text part of the bot, rendered as markdown without a bubble. */
const BotText: TextMessagePartComponent = ({ text }) => {
  const streaming = useAuiState((state) => state.message.role === "assistant" && state.message.status.type === "running");
  if (text.trim() === "") return null;
  const pieces = splitVisualMarkers(text, { streaming });
  if (pieces.length === 1 && pieces[0]!.kind === "text" && pieces[0]!.text === text) return (
    <div className={cn(TEXT, "w-full text-bubble-bot-foreground")}>
      <MarkdownText interactiveTables streaming={streaming} />
    </div>
  );
  // Visuals the bot placed in its answer sit between the parts of the text, as the bot wrote them.
  return <>{pieces.map((piece, index) => piece.kind === "visual"
    ? <PlacedVisual key={piece.surfaceId} surfaceId={piece.surfaceId} />
    : <div key={`text-${index}`} className={cn(TEXT, "w-full text-bubble-bot-foreground")}>
      <TextMessagePartProvider text={piece.text} isRunning={streaming && index === pieces.length - 1}>
        <MarkdownText interactiveTables streaming={streaming} />
      </TextMessagePartProvider>
    </div>)}</>;
};

/**
 * User turns sit on the right. The bot's messages span the column.
 * Copy appears when the message is hovered or focused.
 */
export default function Message() {
  const isUser = useAuiState((state) => state.message.role === "user");
  const voice = useAuiState((state) => state.message.metadata.custom.voice === true);
  const canRead = useAuiState((state) => state.thread.capabilities.speech && state.message.role === "assistant" &&
    state.message.status.type !== "running" && state.message.content.some((part) => part.type === "text" && part.text.trim()));
  const messageId = useAuiState((state) => state.message.id);
  const botSender = useAuiState((state) => state.message.metadata.custom.botMessage as BotMessageView | undefined);
  const attachments = useAuiState((state) => state.message.metadata.custom.attachments as Attachment[] | undefined);
  const userText = useAuiState((state) => (state.message.role === "user" ? state.message.content.map((part) => (part.type === "text" ? part.text : "")).join("") : ""));
  const actionLabel = readA2uiActionLabel(userText);
  const groupTask = isUser ? readChannelTaskPacket(userText) : null;
  const hasContent = useAuiState((state) =>
    state.message.content.some((part) => part.type !== "text" || part.text.trim() !== ""),
  );
  const noVisibleParts = useHiddenAssistantMessage();
  const showActions = useMessageActions();
  const teachDraft = useAuiState((state) => state.message.metadata.custom.teachDraft as TeachDraftCard | undefined);
  if (teachDraft) return <DraftSkillCard card={teachDraft} />;

  // A run that failed before the model said anything leaves an empty message behind; the run
  // error notice explains it, so the empty bubble is not drawn.
  if ((!hasContent || noVisibleParts) && !attachments?.length) return null;

  return (
    <MessagePrimitive.Root {...(isUser && !botSender ? { [TURN_ANCHOR_ATTRIBUTE]: messageId } : {})}
      className={cn("group/message my-3 flex flex-col gap-1", isUser ? "items-end" : "items-start")}>
      {actionLabel !== null ? (
        <div className={cn(TEXT, "flex max-w-[80%] items-start gap-2 text-muted-foreground")}>
          <IconClick className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 whitespace-pre-wrap">{actionLabel}</span>
        </div>
      ) : isUser ? (hasContent || botSender || voice) && (
        <div className={cn(TEXT, "max-w-[80%] rounded-2xl bg-bubble-user px-3.5 py-2 whitespace-pre-wrap text-bubble-user-foreground")}>
          {botSender && <BotMessageMarker origin={botSender} />}
          {voice && <span className="mb-1 flex items-center gap-1 text-xs opacity-75"><IconMicrophone className="size-3" aria-hidden="true" />Voice</span>}
          {groupTask ? (
            <div data-group-task>
              <p className="mb-1 text-xs font-medium">
                {groupTask.requestedBy ? `Asked by ${groupTask.requestedBy}` : `From ${groupTask.from}`} in {groupTask.channelName}
                {groupTask.peers.length > 0 ? ` · also asked: ${groupTask.peers.join(", ")}` : ""}
              </p>
              <p>{groupTask.text}</p>
            </div>
          ) : <MessagePrimitive.Parts components={botSender ? { Text: BotSenderText } : undefined} />}
        </div>
      ) : (
        !noVisibleParts && <ToolParts Text={BotText} />
      )}
      <FileChips attachments={attachments} inlineImages={!isUser} />
      {!isUser && <MemoryChanges />}
      {showActions && <div className={cn("flex min-h-7 flex-wrap items-center gap-1", isUser && "justify-end")}>
        <ReactionPills />
        <ActionBarPrimitive.Root className={cn("flex items-center gap-0.5", REVEAL_ON_INTERACTION)}>
          <CopyButton />
          {canRead && <ReadAloudButton />}
          <ReactionPicker />
        </ActionBarPrimitive.Root>
      </div>}
    </MessagePrimitive.Root>
  );
}
