import { IconDots } from "@tabler/icons-react";
import type { Bot } from "../../api/bots";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";

export default function BotRosterMenu({ bot, open, onOpenChange, busy, up, down, onPin, onMove, onArchive }: {
  bot: Bot; open: boolean; onOpenChange: (open: boolean) => void; busy: boolean;
  up?: string; down?: string; onPin: () => void; onMove: (id: string) => void; onArchive: () => void;
}) {
  return <DropdownMenu open={open} onOpenChange={onOpenChange}>
    <DropdownMenuTrigger render={<Button size="icon" variant="ghost" aria-label={`Actions for ${bot.name}`} disabled={busy} className="size-8 shrink-0" />}><IconDots /></DropdownMenuTrigger>
    <DropdownMenuContent aria-label={`Actions for ${bot.name}`}>
      <DropdownMenuItem disabled={busy} onClick={onPin}>{bot.pinned ? "Unpin" : "Pin"}</DropdownMenuItem>
      <DropdownMenuItem disabled={busy || !up} onClick={() => up && onMove(up)}>Move up</DropdownMenuItem>
      <DropdownMenuItem disabled={busy || !down} onClick={() => down && onMove(down)}>Move down</DropdownMenuItem>
      <DropdownMenuItem disabled={busy} onClick={onArchive}>Archive…</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>;
}
