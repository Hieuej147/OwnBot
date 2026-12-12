import type { Bot } from "../../api/bots";
import { Avatar } from "../bots/bot-avatar";
import type { AvatarMotionId } from "../../lib/avatar/avatar-motion";

/** What an empty chat shows: who the bot is and what it is for. */
export default function EmptyChat({ bot, motion }: { bot: Bot; motion: AvatarMotionId }) {
  return (
    <div className="flex flex-col items-center gap-3 px-6 py-16 text-center">
      <Avatar bot={bot} size="lg" motion={motion} />
      <h2 className="text-lg font-semibold">{bot.name}</h2>
      <p className="max-w-md text-sm text-muted-foreground">
        {bot.description.trim() || "Send a message to start chatting."}
      </p>
    </div>
  );
}
