import { useId, useState } from "react";
import { CHANNEL_MEMBER_MAX, type ChannelRecord } from "@ownbot/contracts";
import { IconX } from "@tabler/icons-react";
import type { Bot } from "../../lib/bots/types";
import { channelErrorText } from "../../lib/channels/channel-errors";
import { useChannelMembers } from "../../lib/channels/queries";
import { Avatar } from "../bots/bot-avatar";
import { Button } from "../ui/button";
import { IconButton } from "../ui/icon-button";
import { fieldClassName } from "../ui/input";
import { Initial } from "../ui/settings-rows";
import { cn } from "../../lib/utils";

/**
 * Add one of your bots or remove a member. A removed bot keeps its earlier messages but no longer
 * reads or posts here.
 */
export default function ChannelMembers({ channel, bots }: { channel: ChannelRecord; bots: readonly Bot[] | undefined }) {
  const { add, remove } = useChannelMembers(channel.id);
  const [choice, setChoice] = useState("");
  const selectId = useId();
  const botsById = new Map((bots ?? []).map((bot) => [bot.id, bot]));
  const memberIds = new Set(channel.members.map((member) => member.botId));
  const addable = (bots ?? []).filter((bot) => !memberIds.has(bot.id));
  const full = channel.members.length >= CHANNEL_MEMBER_MAX;
  const error = add.error ?? remove.error;

  return (
    <section aria-label="Members" className="flex flex-col gap-3">
      <ul className="flex flex-col gap-1">
        {channel.members.length === 0 ? <li className="text-sm text-muted-foreground">No bots yet.</li> : null}
        {channel.members.map((member) => {
          const bot = botsById.get(member.botId);
          return (
            <li key={member.botId} className="flex items-center gap-2 rounded-lg px-1 py-1">
              {bot ? <Avatar bot={bot} size="sm" /> : <Initial text={member.name} />}
              <span className="min-w-0 flex-1 truncate text-sm font-medium">{member.name}</span>
              {!bot && <span className="text-xs text-muted-foreground">Cannot take tasks</span>}
              <IconButton label={`Remove ${member.name}`} icon={<IconX />} disabled={remove.isPending} onClick={() => remove.mutate(member.botId)} />
            </li>
          );
        })}
      </ul>
      <form className="flex items-center gap-2" onSubmit={(event) => {
        event.preventDefault();
        if (choice) add.mutate(choice, { onSuccess: () => setChoice("") });
      }}>
        <label htmlFor={selectId} className="sr-only">Bot to add</label>
        <select id={selectId} value={choice} onChange={(event) => setChoice(event.target.value)} disabled={full || addable.length === 0}
          className={cn(fieldClassName, "h-8 flex-1 py-0 text-sm")}>
          <option value="">{full ? `A group holds ${CHANNEL_MEMBER_MAX} bots` : addable.length === 0 ? "No other CLI bots" : "Choose a bot to add"}</option>
          {addable.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
        </select>
        <Button type="submit" size="sm" variant="outline" disabled={!choice || add.isPending || full}>Add</Button>
      </form>
      {error ? <p role="alert" className="text-sm font-medium">{channelErrorText(error)}</p> : null}
    </section>
  );
}
