import { Link } from "react-router-dom";
import type { BotMessageView } from "@ownbot/contracts";
import { chatPath } from "../../app/routes";

/**
 * Who sent a teammate message, a link to the chat it was sent from, and for a reply the start of
 * the request it answers.
 */
export default function BotMessageMarker({ origin }: { origin: BotMessageView }) {
  return (
    <div data-bot-message className="mb-1 space-y-1 text-xs">
      <p className="font-medium">
        {origin.replyToMessageId ? "Reply from" : "From"} {origin.senderName}
        {origin.sourceThreadId ? (
          <>
            {" · "}
            <Link to={chatPath(origin.sourceThreadId)} className="underline underline-offset-2 hover:no-underline">
              Open {origin.senderName}'s chat
            </Link>
          </>
        ) : null}
      </p>
      {origin.quote !== undefined ? (
        <blockquote className="line-clamp-3 border-l-2 border-current/30 pl-2 opacity-80">{origin.quote}</blockquote>
      ) : null}
    </div>
  );
}
