import { useId, useState, type FormEvent } from "react";
import { CHANNEL_MEMBER_MAX, CHANNEL_NAME_MAX_LENGTH, type ChannelRecord } from "@ownbot/contracts";
import type { Bot } from "../../lib/bots/types";
import { channelErrorText } from "../../lib/channels/channel-errors";
import { useCreateChannel } from "../../lib/channels/queries";
import { Avatar } from "../bots/bot-avatar";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";

/**
 * A new group starts with a name and a selection of CLI bots.
 */
export default function NewChannelDialog({ open, bots, onOpenChange, onCreated }: {
  open: boolean;
  bots: readonly Bot[];
  onOpenChange: (open: boolean) => void;
  onCreated: (channel: ChannelRecord) => void;
}) {
  const create = useCreateChannel();
  const [name, setName] = useState("");
  const [chosen, setChosen] = useState<string[]>([]);
  const nameId = useId();
  const result = create.data;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!name.trim() || create.isPending) return;
    create.mutate({ name, botIds: chosen }, { onSuccess: (created) => { if (!created.memberError) onCreated(created.channel); } });
  }
  const toggle = (botId: string) => setChosen((current) => current.includes(botId) ? current.filter((id) => id !== botId) : current.length < CHANNEL_MEMBER_MAX ? [...current, botId] : current);

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!create.isPending) onOpenChange(next); }}>
      <DialogContent>
        <DialogTitle>New group</DialogTitle>
        <DialogDescription>Notes go to everyone. A task goes to one bot you choose, which answers in the group.</DialogDescription>
        <form onSubmit={submit} className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <label htmlFor={nameId} className="text-sm font-medium">Name</label>
            <Input id={nameId} value={name} maxLength={CHANNEL_NAME_MAX_LENGTH} required onChange={(event) => setName(event.target.value)} />
          </div>
          <fieldset className="flex flex-col gap-1.5">
            <legend className="mb-1.5 text-sm font-medium">Bots <span className="font-normal text-muted-foreground">({chosen.length}/{CHANNEL_MEMBER_MAX})</span></legend>
            {bots.length === 0 ? <p className="text-sm text-muted-foreground">No bots yet. You can add them later.</p> : null}
            <div className="flex max-h-64 flex-col gap-px overflow-y-auto rounded-lg border border-border p-1">
              {bots.map((bot) => (
                <label key={bot.id} className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 hover:bg-muted">
                  <input type="checkbox" checked={chosen.includes(bot.id)} onChange={() => toggle(bot.id)} disabled={!chosen.includes(bot.id) && chosen.length >= CHANNEL_MEMBER_MAX} />
                  <Avatar bot={bot} size="sm" />
                  <span className="min-w-0 flex-1 truncate text-sm">{bot.name}</span>
                </label>
              ))}
            </div>
          </fieldset>
          {create.error ? <p role="alert" className="text-sm font-medium">{channelErrorText(create.error)}</p> : null}
          {result?.memberError ? (
            <p role="alert" className="text-sm font-medium">
              The group was created, but not every bot could be added: {channelErrorText(result.memberError)}
              {" "}<Button type="button" size="xs" variant="outline" onClick={() => onCreated(result.channel)}>Open group</Button>
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" disabled={create.isPending} onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={create.isPending || !name.trim() || Boolean(result?.memberError)}>{create.isPending ? "Creating…" : "Create group"}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
