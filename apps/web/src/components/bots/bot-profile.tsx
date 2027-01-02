import { useState } from "react";
import { Link } from "react-router-dom";
import { IconArchive, IconMessage, IconPin, IconPinnedOff, IconSettings } from "@tabler/icons-react";
import { PROVIDER_NAMES } from "@ownbot/contracts";
import type { Bot } from "../../lib/bots/types";
import type { AvatarMotionId } from "../../lib/avatar/avatar-motion";
import type { AppearancePatch } from "../../lib/avatar/avatar";
import type { BotSection } from "../../app/routes";
import { useOpenBotInbox } from "../../lib/chat/use-open-bot-inbox";
import { useOwnerModelLabel } from "../../lib/providers/queries";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { AppearancePicker } from "./settings/bot-settings";
import ConnectionsSummary from "./connectors/connections-summary";
import RoutinesSection from "./routines/routines-section";
import type { RosterControls } from "./bot-roster";

interface BotProfileProps {
  bot: Bot;
  motion: AvatarMotionId;
  chatHref: string;
  onOpenSettings: (section: BotSection, routine?: string) => void;
  onAppearanceChange: (patch: AppearancePatch) => Promise<void>;
  roster: RosterControls;
}

/**
 * A bot's profile, after OpenBot's bot profile (app/src/components/bot-profile, MIT, © CopilotKit):
 * its look and summary, its routines and connections at a glance, and Manage. Configuration opens
 * the settings sections only on request.
 */
export default function BotProfile(props: BotProfileProps) {
  return <Profile key={props.bot.id} {...props} />;
}

function Profile({ bot, motion, chatHref, onOpenSettings, onAppearanceChange, roster }: BotProfileProps) {
  const remote = bot.runtime.kind === "agui_remote";
  const runtimeName = bot.runtime.kind === "cli" && bot.runtime.provider ? PROVIDER_NAMES[bot.runtime.provider] : "Choose a provider";
  const ownerModel = useOwnerModelLabel(bot.runtime.kind === "cli" ? bot.runtime.provider : null, bot.memberPrivate === true);
  const [archiving, setArchiving] = useState(false);
  const inbox = useOpenBotInbox(bot.id);
  return <>
    <section aria-label="Bot overview" className="flex flex-col gap-3">
      <AppearancePicker bot={bot} motion={motion} onChange={onAppearanceChange} />
      {bot.description && <p className="text-sm whitespace-pre-wrap text-muted-foreground">{bot.description}</p>}
      <p className="text-xs break-words text-muted-foreground">{remote ? "External AG-UI agent" : `${runtimeName} · ${ownerModel.label === undefined ? bot.modelId ?? "Default model" : `Model chosen by the host owner: ${ownerModel.label}`}`}</p>
      <div className="flex flex-wrap gap-2">
        {bot.runtime.kind !== "cli" ? <Button render={<Link to={chatHref} />}><IconMessage />Chat</Button>
          : <Button disabled={inbox.isPending} onClick={inbox.open}><IconMessage />Chat</Button>}
        <Button variant="outline" onClick={() => onOpenSettings("general")}><IconSettings />Bot settings</Button>
      </div>
      {inbox.isError && <p role="alert" className="text-sm font-medium">Could not open the bot inbox.</p>}
    </section>
    <RoutinesSection bot={bot} compact onOpen={(routine) => onOpenSettings("routines", routine)} />
    <ConnectionsSummary bot={bot} onManage={() => onOpenSettings("connections")} />
    <section aria-labelledby="bot-manage" className="flex flex-col gap-2">
      <h2 id="bot-manage" className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Manage</h2>
      {roster.error ? <p role="alert" className="text-sm font-medium">{roster.error}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={roster.busy} onClick={() => void roster.pin(bot.id)}>{bot.pinned ? <IconPinnedOff /> : <IconPin />}{bot.pinned ? "Unpin" : "Pin"}</Button>
        <Button variant="destructive" disabled={roster.busy} onClick={() => setArchiving(true)}><IconArchive />Archive…</Button>
      </div>
    </section>
    {archiving ? (
      <ConfirmDialog
        title={`Archive ${bot.name}?`}
        description="This bot will leave the roster. Its conversation history will be kept."
        confirmLabel="Archive"
        busy={roster.busy}
        error={roster.error}
        onCancel={() => setArchiving(false)}
        onConfirm={async () => { if (await roster.archive(bot.id)) setArchiving(false); }}
      />
    ) : null}
  </>;
}
