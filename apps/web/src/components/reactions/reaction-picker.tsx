import { useState } from "react";
import { useAuiState } from "@assistant-ui/react";
import { REACTION_EMOJIS } from "@ownbot/contracts";
import { IconMoodPlus } from "@tabler/icons-react";
import { Button } from "../ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { cn } from "../../lib/utils";
import { useThreadReactions } from "./thread-reactions";
import { useMessageReactions } from "../../lib/reactions/use-message-reactions";

/** A smiley-plus button that opens the emoji the server allows; picking one toggles it. */
export default function ReactionPicker() {
  const [open, setOpen] = useState(false);
  const messageId = useAuiState((state) => state.message.id);
  const { toggle } = useThreadReactions();
  const { reactions, disabled } = useMessageReactions();

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button variant="ghost" size="icon" aria-label="Add reaction" disabled={disabled} className="size-7" />}>
        <IconMoodPlus />
      </PopoverTrigger>
      <PopoverContent aria-label="Reactions" className="flex w-auto gap-1 p-1.5">
        {REACTION_EMOJIS.map((emoji) => {
          const reacted = reactions.some((reaction) => reaction.emoji === emoji && reaction.reacted);
          return (
            <button
              key={emoji}
              type="button"
              aria-pressed={reacted}
              aria-label={`React with ${emoji}`}
              onClick={() => {
                void toggle(messageId, emoji);
                setOpen(false);
              }}
              className={cn(
                "size-8 rounded-md text-lg transition-colors hover:bg-accent",
                reacted && "bg-accent ring-1 ring-foreground",
              )}
            >
              {emoji}
            </button>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}
