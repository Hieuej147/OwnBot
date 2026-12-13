import { useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { IconArrowUp, IconPlayerStopFilled, IconX } from "@tabler/icons-react";
import { CHANNEL_MESSAGE_MAX_CHARACTERS, EVERYONE_MENTION, plainMentionText, type ChannelMessage, type ChannelTask } from "@ownbot/contracts";
import type { Bot } from "../../lib/bots/types";
import { sendAttempt, type SendAttempt } from "@ownbot/client-core";
import { channelErrorText } from "../../lib/channels/channel-errors";
import { insertMention, mentionOptions, mentionQuery, wireText, type PickedMention } from "@ownbot/client-core";
import { useChannelSend } from "../../lib/channels/queries";
import MentionList from "../mentions/mention-list";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";

interface Draft { text: string; picks: PickedMention[]; replyTo: ChannelMessage | null }
type Typed = Omit<Draft, "replyTo">;

const sentOf = (draft: Draft): { text: string; replyToMessageId: string | null } => ({ text: wireText(draft.text, draft.picks), replyToMessageId: draft.replyTo?.id ?? null });
const isSent = (draft: Draft, attempt: Pick<SendAttempt, "text" | "replyToMessageId">) => {
  const now = sentOf(draft);
  return now.text === attempt.text && now.replyToMessageId === attempt.replyToMessageId;
};

/**
 * The picker lists members and @everyone. Leading mentions address those bots and a reply
 * addresses the author. The server handles other messages through its group routing rules.
 * One press of Send is one operation id: a retry of the same text and reply reuses it.
 *
 * The person may keep writing while a send is in flight. When it lands, the box is cleared only if
 * it still holds what was sent; a failure is shown, and offered again, only while the draft still
 * matches what failed.
 */
export default function ChannelComposer({ channelId, members, botsById, replyTo, onReplyDone, onSent, onStop, disabled }: {
  channelId: string;
  /** Members that can take work: active CLI bots. */
  members: readonly PickedMention[];
  botsById: ReadonlyMap<string, Bot>;
  /** A message the person chose to reply to; the composer keeps it until sent or cancelled. */
  replyTo: ChannelMessage | null;
  /** The reply to this message was sent or cancelled: the page lets it go if it still shows it. */
  onReplyDone: (messageId: string) => void;
  onSent: (task: ChannelTask) => void;
  /** Members are at work: Stop ends every open run of the group. */
  onStop?: (() => void) | undefined;
  /** The group is archived: nothing can be sent. */
  disabled?: boolean;
}) {
  const [draft, setDraft] = useState<Typed>({ text: "", picks: [] });
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [pickerClosed, setPickerClosed] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  // Where the caret goes once a picked name is in the box (see pick).
  const placeCaret = useRef<{ text: string; caret: number } | null>(null);
  useLayoutEffect(() => {
    const place = placeCaret.current;
    if (!place || !box.current) return;
    placeCaret.current = null;
    // Typing that landed after the pick already moved the caret; leave it there.
    if (box.current.value === place.text) { box.current.setSelectionRange(place.caret, place.caret); box.current.focus(); }
  });
  const ids = { text: useId(), list: useId() };
  const send = useChannelSend(channelId, onSent);
  // A send that lands later compares with the reply shown then, not the one it started with.
  const replyRef = useRef(replyTo);
  replyRef.current = replyTo;
  // The reply the page chose is part of what is sent.
  const current: Draft = { ...draft, replyTo };
  const blank = current.text.trim().length === 0;
  const failed = send.isError && send.variables && isSent(current, send.variables) ? send.variables : null;
  const query = pickerClosed ? null : mentionQuery(current.text, caret);
  const options = query ? mentionOptions(members, query.query) : [];
  const picking = options.length > 0;

  const edit = (patch: Partial<Typed>) => setDraft((previous) => ({ ...previous, ...patch }));
  function sendNow(attempt: SendAttempt) {
    send.mutate(attempt, {
      onSuccess: () => {
        setDraft((latest) => (isSent({ ...latest, replyTo: replyRef.current }, attempt) ? { text: "", picks: [] } : latest));
        if (attempt.replyToMessageId) onReplyDone(attempt.replyToMessageId);
      },
    });
  }
  function submit(event?: FormEvent) {
    event?.preventDefault();
    if (send.isPending || blank || disabled) return;
    sendNow(sendAttempt(failed, sentOf(current), () => crypto.randomUUID()));
  }
  function pick(index: number) {
    const option = options[index];
    if (!option || !query) return;
    const label = option.kind === "everyone" ? EVERYONE_MENTION.slice(1) : option.member.name;
    const next = insertMention(current.text, query.start, caret, label);
    edit({ text: next.text, picks: option.kind === "member" ? [...current.picks.filter((p) => p.botId !== option.member.botId), option.member] : current.picks });
    setCaret(next.caret);
    setActive(0);
    // Put the caret after the name as soon as React has written it, before any later keystroke.
    placeCaret.current = next;
  }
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
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); submit(); }
  }
  const replyAuthor = current.replyTo ? (current.replyTo.author.kind === "bot" ? current.replyTo.author.name : current.replyTo.author.name ?? "You") : "";

  return (
    <form onSubmit={submit} className="relative flex flex-col gap-1 rounded-2xl border border-border bg-background p-2 shadow-xs">
      {picking ? <MentionList id={ids.list} label="Mention a bot" options={options} active={active} botsById={botsById} onPick={pick} /> : null}
      {current.replyTo ? (
        <div className="flex items-center gap-2 rounded-lg bg-muted px-2 py-1 text-xs">
          <span className="min-w-0 flex-1 truncate"><span className="font-medium">Replying to {replyAuthor}:</span> {plainMentionText(current.replyTo.text)}</span>
          <button type="button" aria-label="Cancel reply" className="grid size-5 place-items-center rounded hover:bg-foreground/10"
            onClick={() => onReplyDone(current.replyTo!.id)}><IconX className="size-3.5" /></button>
        </div>
      ) : null}
      <label htmlFor={ids.text} className="sr-only">Message</label>
      <Textarea ref={box} id={ids.text} value={current.text} maxLength={CHANNEL_MESSAGE_MAX_CHARACTERS} rows={2} disabled={disabled}
        role="combobox" aria-expanded={picking} aria-controls={picking ? ids.list : undefined} aria-autocomplete="list"
        placeholder={disabled ? "This group is archived." : members.length > 1 ? "Message the group. Start with @ to ask a bot." : "Message the group"}
        className="resize-none border-0 shadow-none focus-visible:ring-0 dark:bg-transparent"
        onChange={(event) => { edit({ text: event.target.value }); setCaret(event.target.selectionStart); setPickerClosed(false); setActive(0); }}
        onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
        onKeyDown={onKeyDown} />
      {failed ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 px-1 text-sm font-medium">
          <span>{channelErrorText(send.error)}</span>
          <Button type="button" size="xs" variant="outline" disabled={send.isPending} onClick={() => sendNow(failed)}>Try again</Button>
        </div>
      ) : null}
      <div className="flex items-center gap-2 px-1">
        <p className="flex-1 text-xs text-pretty text-muted-foreground">
          {members.length === 0 ? "Add a CLI bot to this group to ask it." : "Start with @ to ask a bot. Replies go to the bot you reply to."}
        </p>
        {onStop ? <Button type="button" size="icon-sm" variant="outline" aria-label="Stop all work" onClick={onStop}><IconPlayerStopFilled className="fill-current" /></Button> : null}
        <Button type="submit" size="icon-sm" aria-label="Send" disabled={send.isPending || blank || disabled}><IconArrowUp /></Button>
      </div>
    </form>
  );
}
