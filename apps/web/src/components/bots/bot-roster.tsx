import { useState } from "react";
import { Link } from "react-router-dom";
import { IconPin } from "@tabler/icons-react";
import { PROVIDER_NAMES } from "@ownbot/contracts";
import type { Bot } from "../../lib/bots/types";
import type { AvatarMotionId } from "../../lib/avatar/avatar-motion";
import { canMove } from "../../lib/bots/roster";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { Avatar } from "./bot-avatar";
import { UnreadChatCount } from "../threads/unread";
import BotRosterMenu from "./bot-roster-menu";

/** What the roster can change; the page wires it to the server (pin, order, archive). */
export interface RosterControls {
  busy: boolean;
  error: string | null;
  pin: (id: string) => Promise<boolean>;
  reorder: (id: string, target: string) => Promise<boolean>;
  archive: (id: string) => Promise<boolean>;
}

/**
 * Every bot, in the server's order (default, pinned, then by position), after OpenBot's BotRoster
 * (app/src/components/bots/bot-roster.tsx, MIT, © CopilotKit). Each row opens the bot's profile; its
 * menu pins, moves or archives it, and archiving asks first.
 */
export default function BotRoster({ bots, roster, botHref, motionOf, canManage = true }: {
  bots: readonly Bot[];
  roster: RosterControls;
  canManage?: boolean;
  botHref: (botId: string) => string;
  motionOf: (bot: Bot) => AvatarMotionId;
}) {
  const [menuId, setMenuId] = useState<string | null>(null);
  const [archiving, setArchiving] = useState<Bot | null>(null);
  return (
    <>
      {roster.error ? <p role="alert" className="text-sm font-medium">{roster.error}</p> : null}
      <ul aria-label="Bots" className="flex flex-col divide-y divide-border rounded-xl border border-border bg-card">
        {bots.map((bot, index) => {
          const up = bots[index - 1];
          const down = bots[index + 1];
          return (
            <li key={bot.id} className="flex items-center gap-3 px-3 py-2.5">
              <Link to={botHref(bot.id)} className="flex min-w-0 flex-1 items-center gap-3 rounded-lg outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
                <Avatar bot={bot} size="sm" motion={motionOf(bot)} />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="flex items-center gap-1.5 text-sm font-medium">
                    <span className="truncate">{bot.name}</span>
                    {bot.pinned ? <IconPin aria-label="Pinned" className="size-3.5 text-muted-foreground" /> : null}
                  </span>
                  <span className="truncate text-xs text-muted-foreground">
                    {bot.description || (bot.runtime.kind === "cli" ? (bot.runtime.provider ? PROVIDER_NAMES[bot.runtime.provider] : "Choose a provider") : "External AG-UI agent")}
                  </span>
                </span>
                <UnreadChatCount count={bot.unreadChats} />
              </Link>
              {(canManage || bot.workspaceOwned) && <BotRosterMenu
                bot={bot}
                open={menuId === bot.id}
                onOpenChange={(open) => setMenuId(open ? bot.id : null)}
                busy={roster.busy}
                {...(up && canMove(bot, up) ? { up: up.id } : {})}
                {...(down && canMove(bot, down) ? { down: down.id } : {})}
                onPin={() => void roster.pin(bot.id)}
                onMove={(target) => void roster.reorder(bot.id, target)}
                onArchive={() => setArchiving(bot)}
              />}
            </li>
          );
        })}
      </ul>
      {archiving ? (
        <ConfirmDialog
          title={`Archive ${archiving.name}?`}
          description="This bot will leave the roster. Its conversation history will be kept."
          confirmLabel="Archive"
          busy={roster.busy}
          error={roster.error}
          onCancel={() => setArchiving(null)}
          onConfirm={async () => { if (await roster.archive(archiving.id)) setArchiving(null); }}
        />
      ) : null}
    </>
  );
}
