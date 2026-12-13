import { useId, useState, type FormEvent } from "react";
import { CHANNEL_INSTRUCTIONS_MAX_LENGTH, CHANNEL_MEMORY_LIMIT, CHANNEL_MEMORY_MAX_CHARACTERS, CHANNEL_NAME_MAX_LENGTH, type ChannelRecord } from "@ownbot/contracts";
import { channelErrorText } from "../../lib/channels/channel-errors";
import { useChannelMemories, useResetChannelContext, useUpdateChannel } from "../../lib/channels/queries";
import { cn } from "../../lib/utils";
import { useGroupRoutines } from "../../lib/routines/group-routines";
import { routineSummary } from "@ownbot/client-core";
import { routineError } from "../../lib/routines/routine-error";
import RoutineForm from "../bots/routines/routine-form";
import { Button } from "../ui/button";
import { fieldClassName, Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

/**
 * Group settings cover its name, shared purpose, routing lead, saved memories and archive. Archiving keeps
 * the history and the members; restore makes the group writable again.
 */
export default function ChannelSettings({ channel }: { channel: ChannelRecord }) {
  const update = useUpdateChannel(channel.id);
  return (
    <div className="flex flex-col gap-6">
      {/* Only the details form restarts from a saved change; the other sections keep their state (a new message also changes updatedAt). */}
      <ChannelDetails key={channel.updatedAt} channel={channel} update={update} />
      <ChannelMemories channel={channel} />
      <ChannelRoutines channel={channel} />
      <ChannelContextReset channel={channel} />
      <section aria-label="Archive" className="flex flex-col gap-2 border-t border-border pt-4">
        <h3 className="text-sm font-medium">{channel.archivedAt ? "Archived" : "Archive"}</h3>
        <p className="text-xs text-pretty text-muted-foreground">
          {channel.archivedAt
            ? "Nothing can be sent here. The history and the members are kept."
            : "Archiving stops the group's running work and keeps its history and members. You can restore it later."}
        </p>
        <Button variant={channel.archivedAt ? "outline" : "destructive"} size="sm" className="self-start" disabled={update.isPending}
          onClick={() => update.mutate({ archived: !channel.archivedAt })}>
          {channel.archivedAt ? "Restore group" : "Archive group"}
        </Button>
      </section>
    </div>
  );
}

function ChannelDetails({ channel, update }: { channel: ChannelRecord; update: ReturnType<typeof useUpdateChannel> }) {
  const ids = { name: useId(), instructions: useId(), lead: useId(), isolated: useId() };
  const [name, setName] = useState(channel.name);
  const [instructions, setInstructions] = useState(channel.instructions);
  const [lead, setLead] = useState(channel.leadBotId ?? "");
  const [isolated, setIsolated] = useState(channel.isolated);
  const changed = name.trim() !== channel.name || instructions !== channel.instructions || (lead || null) !== channel.leadBotId || isolated !== channel.isolated;

  function save(event: FormEvent) {
    event.preventDefault();
    if (!changed || !name.trim()) return;
    update.mutate({
      ...(name.trim() !== channel.name ? { name: name.trim() } : {}),
      ...(instructions !== channel.instructions ? { instructions } : {}),
      ...((lead || null) !== channel.leadBotId ? { leadBotId: lead || null } : {}),
      ...(isolated !== channel.isolated ? { isolated } : {}),
    });
  }

  return (
      <form onSubmit={save} className="flex flex-col gap-3">
        <label htmlFor={ids.name} className="text-sm font-medium">Name</label>
        <Input id={ids.name} value={name} maxLength={CHANNEL_NAME_MAX_LENGTH} onChange={(event) => setName(event.target.value)} />
        <label htmlFor={ids.instructions} className="text-sm font-medium">What this group is for</label>
        <Textarea id={ids.instructions} value={instructions} rows={4} maxLength={CHANNEL_INSTRUCTIONS_MAX_LENGTH}
          placeholder="The goal and how the bots should work together. Every bot here reads it."
          onChange={(event) => setInstructions(event.target.value)} />
        <label htmlFor={ids.lead} className="text-sm font-medium">Lead</label>
        <select id={ids.lead} value={lead} onChange={(event) => setLead(event.target.value)} className={cn(fieldClassName, "h-9")}>
          <option value="">No lead</option>
          {channel.members.map((member) => <option key={member.botId} value={member.botId}>{member.name}</option>)}
        </select>
        <p className="text-xs text-pretty text-muted-foreground">
          The lead chooses who answers a message that names no bot. Without a lead, such a message is kept as a note, unless the group has one bot.
        </p>
        <div className="flex items-start gap-2">
          <input id={ids.isolated} type="checkbox" className="mt-0.5" checked={isolated} onChange={(event) => setIsolated(event.target.checked)} />
          <label htmlFor={ids.isolated} className="flex flex-col gap-0.5 text-sm">
            <span className="font-medium">Isolated</span>
            <span className="text-xs text-pretty text-muted-foreground">What the bots learn here stays in this group and does not reach their other chats.</span>
          </label>
        </div>
        {update.isError ? <p role="alert" className="text-sm font-medium">{channelErrorText(update.error)}</p> : null}
        <div className="flex justify-end">
          <Button type="submit" size="sm" disabled={!changed || !name.trim() || update.isPending}>Save</Button>
        </div>
      </form>
  );
}

/**
 * The group's routines use the Rakazo routine model. Each posts its
 * instruction here on its schedule as a request for one member. Run now posts it at once.
 */
function ChannelRoutines({ channel }: { channel: ChannelRecord }) {
  const { list, toggle, remove, runNow, refresh } = useGroupRoutines(channel.id);
  const memberId = useId();
  const [creating, setCreating] = useState(false);
  const [member, setMember] = useState(channel.leadBotId ?? channel.members[0]?.botId ?? "");
  const routines = list.data ?? [];
  const nameOf = (botId: string) => channel.members.find((entry) => entry.botId === botId)?.name ?? "A former member";
  const error = toggle.error ?? remove.error ?? runNow.error;
  return (
    <section aria-label="Routines" className="flex flex-col gap-2 border-t border-border pt-4">
      <h3 className="text-sm font-medium">Routines</h3>
      <p className="text-xs text-pretty text-muted-foreground">A routine sends its instruction to this group on a schedule, as a request for one member.</p>
      {routines.length > 0 ? (
        <ul className="flex flex-col gap-2">
          {routines.map((routine) => (
            <li key={routine.id} className="flex flex-wrap items-center gap-2 text-sm">
              <span className="min-w-0 flex-1">
                <span className="font-medium">{routine.name}</span>
                <span className="block text-xs text-muted-foreground">{routineSummary(routine)} · {nameOf(routine.botId)}{routine.enabled ? "" : " · Paused"}</span>
              </span>
              <Button type="button" size="xs" variant="ghost" disabled={runNow.isPending} onClick={() => runNow.mutate(routine.id)}>Run now</Button>
              <Button type="button" size="xs" variant="ghost" disabled={toggle.isPending} onClick={() => toggle.mutate({ id: routine.id, enabled: !routine.enabled })}>{routine.enabled ? "Pause" : "Resume"}</Button>
              <Button type="button" size="xs" variant="ghost" aria-label={`Delete routine ${routine.name}`} disabled={remove.isPending} onClick={() => remove.mutate(routine.id)}>Delete</Button>
            </li>
          ))}
        </ul>
      ) : list.isSuccess ? <p className="text-sm text-muted-foreground">No routines yet.</p> : null}
      {creating && member ? (
        <div className="flex flex-col gap-2">
          <label htmlFor={memberId} className="text-xs text-muted-foreground">Member that answers</label>
          <select id={memberId} value={member} onChange={(event) => setMember(event.target.value)} className={cn(fieldClassName, "h-9")}>
            {channel.members.map((entry) => <option key={entry.botId} value={entry.botId}>{entry.name}</option>)}
          </select>
          <RoutineForm key={member} botId={member} channelId={channel.id} threads={[]} onCancel={() => setCreating(false)}
            onSaved={async () => { await refresh(); setCreating(false); }} />
        </div>
      ) : (
        <Button type="button" size="sm" variant="outline" className="self-start" disabled={Boolean(channel.archivedAt) || channel.members.length === 0} onClick={() => setCreating(true)}>Create routine</Button>
      )}
      {runNow.isSuccess ? <p role="status" className="text-xs">Posted to the group.</p> : null}
      {error ? <p role="alert" className="text-sm font-medium">{routineError(error)}</p> : null}
    </section>
  );
}

/**
 * Reset the group's context: the bots start over and read only what comes after, while
 * the person keeps the whole history with a divider. Work already running finishes.
 */
function ChannelContextReset({ channel }: { channel: ChannelRecord }) {
  const reset = useResetChannelContext(channel.id);
  const [confirming, setConfirming] = useState(false);
  return (
    <section aria-label="Context" className="flex flex-col gap-2 border-t border-border pt-4">
      <h3 className="text-sm font-medium">Context</h3>
      <p className="text-xs text-pretty text-muted-foreground">
        Reset makes the bots start over here: they read only the messages after it. You still see the whole history.
      </p>
      {confirming ? (
        <div className="flex gap-2">
          <Button type="button" size="sm" variant="destructive" disabled={reset.isPending}
            onClick={() => reset.mutate(undefined, { onSuccess: () => setConfirming(false) })}>Reset context</Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setConfirming(false)}>Keep context</Button>
        </div>
      ) : (
        <Button type="button" size="sm" variant="outline" className="self-start" disabled={Boolean(channel.archivedAt)} onClick={() => setConfirming(true)}>
          Reset context…
        </Button>
      )}
      {reset.isError ? <p role="alert" className="text-sm font-medium">{channelErrorText(reset.error)}</p> : null}
    </section>
  );
}

/**
 * Facts every member keeps: saved by a member with channel_remember or
 * here by the person. Each member's turn gets them as data. Forget removes one for every member.
 */
function ChannelMemories({ channel }: { channel: ChannelRecord }) {
  const { list, add, remove } = useChannelMemories(channel.id);
  const id = useId();
  const [draft, setDraft] = useState("");
  const memories = list.data?.memories ?? [];
  const name = (botId: string | null) => botId === null ? "You" : channel.members.find((member) => member.botId === botId)?.name ?? "A former member";

  function save(event: FormEvent) {
    event.preventDefault();
    if (!draft.trim()) return;
    add.mutate(draft.trim(), { onSuccess: () => setDraft("") });
  }

  return (
    <section aria-label="Memories" className="flex flex-col gap-2 border-t border-border pt-4">
      <h3 className="text-sm font-medium">Memories</h3>
      <p className="text-xs text-pretty text-muted-foreground">
        Facts every bot in this group keeps, up to {CHANNEL_MEMORY_LIMIT}. A bot saves one when it learns something the group should remember.
      </p>
      {memories.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {memories.map((memory) => (
            <li key={memory.id} className="flex items-start gap-2 text-sm">
              <span className="min-w-0 flex-1 break-words">{memory.text}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{name(memory.createdByBotId)}</span>
              <Button type="button" size="xs" variant="ghost" aria-label={`Forget ${memory.text}`} disabled={remove.isPending}
                onClick={() => remove.mutate(memory.id)}>Forget</Button>
            </li>
          ))}
        </ul>
      ) : list.isSuccess ? <p className="text-sm text-muted-foreground">No memories yet.</p> : null}
      <form onSubmit={save} className="flex gap-2">
        <label htmlFor={id} className="sr-only">New memory</label>
        <Input id={id} value={draft} maxLength={CHANNEL_MEMORY_MAX_CHARACTERS} placeholder="Add a fact for every bot here"
          disabled={Boolean(channel.archivedAt)} onChange={(event) => setDraft(event.target.value)} />
        <Button type="submit" size="sm" disabled={!draft.trim() || add.isPending || Boolean(channel.archivedAt)}>Add</Button>
      </form>
      {add.isError || remove.isError ? <p role="alert" className="text-sm font-medium">{channelErrorText(add.error ?? remove.error)}</p> : null}
    </section>
  );
}
