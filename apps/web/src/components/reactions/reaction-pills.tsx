import { useAuiState } from "@assistant-ui/react";
import { cn } from "../../lib/utils";
import { useMessageReactions } from "../../lib/reactions/use-message-reactions";
import { useThreadReactions } from "./thread-reactions";

/**
 * The reactions the message in scope has, as small pills: emoji and count, outlined when the
 * current user reacted. Emoji nobody used are not shown (they are in the ReactionPicker).
 */
export default function ReactionPills() {
  const messageId = useAuiState((state) => state.message.id);
  const { toggle } = useThreadReactions();
  const { reactions, disabled } = useMessageReactions();
  const used = reactions.filter((reaction) => reaction.count > 0);
  if (used.length === 0) return null;

  return (
    <div role="group" aria-label="Reactions" className="flex flex-wrap gap-1">
      {used.map((reaction) => (
        <button
          key={reaction.emoji}
          type="button"
          aria-pressed={reaction.reacted}
          aria-label={`${reaction.emoji} ${reaction.count}${reaction.reacted ? ", you reacted" : ""}`}
          disabled={disabled}
          onClick={() => void toggle(messageId, reaction.emoji)}
          className={cn(
            "flex h-6 items-center gap-1 rounded-full border px-2 text-xs transition-colors disabled:opacity-50",
            reaction.reacted ? "border-foreground bg-accent font-semibold" : "border-border hover:bg-accent",
          )}
        >
          <span aria-hidden="true">{reaction.emoji}</span>
          <span aria-hidden="true">{reaction.count}</span>
        </button>
      ))}
    </div>
  );
}
