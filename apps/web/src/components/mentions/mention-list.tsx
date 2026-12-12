import type { Bot } from "../../lib/bots/types";
import type { mentionOptions } from "../../lib/mentions/mentions";
import { cn } from "../../lib/utils";
import { Avatar } from "../bots/bot-avatar";

/**
 * The "@" list above a composer: the bots the typed name starts, and @everyone where the composer
 * offers it. The composer keeps the selection and the keys; a click picks without taking focus.
 */
export default function MentionList({ id, label, options, active, botsById, onPick }: {
  id: string;
  label: string;
  options: ReturnType<typeof mentionOptions>;
  active: number;
  botsById: ReadonlyMap<string, Bot>;
  onPick: (index: number) => void;
}) {
  return (
    <ul id={id} role="listbox" aria-label={label} className="absolute bottom-full left-2 z-10 mb-1 flex max-h-56 w-64 flex-col overflow-y-auto rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10">
      {options.map((option, index) => {
        const bot = option.kind === "member" ? botsById.get(option.member.botId) : undefined;
        return (
          <li key={option.kind === "member" ? option.member.botId : "everyone"} role="option" aria-selected={index === active}
            onMouseDown={(event) => { event.preventDefault(); onPick(index); }}
            className={cn("flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm", index === active && "bg-accent text-accent-foreground")}>
            {bot ? <Avatar bot={bot} size="sm" className="size-6" /> : <span aria-hidden="true" className="grid size-6 place-items-center rounded-full bg-muted text-xs">@</span>}
            <span className="truncate">{option.kind === "member" ? option.member.name : "everyone"}</span>
            {option.kind === "everyone" ? <span className="ml-auto text-xs text-muted-foreground">All bots</span> : null}
          </li>
        );
      })}
    </ul>
  );
}
