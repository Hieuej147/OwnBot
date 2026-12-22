import { useAuiState } from "@assistant-ui/react";
import { useLayoutEffect, useRef, useState, type RefObject } from "react";

/** Room left above the question once it is lifted to the top of the chat. */
const TOP_GAP = 16;

/** The attribute that marks the root of a message the person sent. */
export const TURN_ANCHOR_ATTRIBUTE = "data-turn-anchor";

/**
 * Lifts the question the person just sent to the top of the chat and keeps it there while the
 * answer streams in below it, as a chat app does. The transcript gets a minimum height that lets
 * the question reach the top; a growing answer simply outgrows it.
 *
 * It keys on the person's message, whose id survives the history reload after a run, not on the
 * bot's live message, which the stored history replaces with another id. A minimum height, not a
 * spacer, holds the room: when a row below the question goes away (the activity row as the answer
 * lands), the transcript keeps its height and the browser has no reason to pull the scroll back.
 */
export function TurnAnchor({ viewport, threadId }: {
  viewport: RefObject<HTMLElement | null>;
  threadId: string | undefined;
}) {
  const sent = useAuiState((state) => {
    for (let index = state.thread.messages.length - 1; index >= 0; index--) {
      const message = state.thread.messages[index]!;
      if (message.role === "user" && !message.metadata.custom?.["botMessage"]) return message.id;
    }
    return null;
  });
  const marker = useRef<HTMLDivElement>(null);
  const seen = useRef<{ threadId: string | undefined; sent: string | null } | null>(null);
  const [anchor, setAnchor] = useState<string | null>(null);

  useLayoutEffect(() => {
    const previous = seen.current;
    seen.current = { threadId, sent };
    if (!previous || previous.threadId !== threadId) {
      setAnchor(null);
      return;
    }
    // Only a message sent while the chat is open moves; opening a chat keeps its usual scroll.
    if (sent !== null && previous.sent !== null && sent !== previous.sent) setAnchor(sent);
  }, [threadId, sent]);

  useLayoutEffect(() => {
    const pane = viewport.current;
    const transcript = marker.current?.parentElement;
    if (!pane || !transcript) return;
    if (!anchor) return;
    const top = (element: Element) => element.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop;
    let scroll = true;
    const update = () => {
      const question = pane.querySelector(`[${TURN_ANCHOR_ATTRIBUTE}="${CSS.escape(anchor)}"]`);
      if (!question) return;
      // Tall enough that scrolling the question to the top stays within the scroll range.
      transcript.style.minHeight = `${Math.ceil(top(question) - top(transcript) - TOP_GAP + pane.clientHeight)}px`;
      // The message can render a frame after its id appears; scroll once it is there.
      if (scroll) {
        scroll = false;
        const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
        pane.scrollTo({ top: Math.max(0, top(question) - TOP_GAP), behavior: reduced ? "auto" : "smooth" });
      }
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(pane);
    observer.observe(transcript);
    return () => {
      observer.disconnect();
      transcript.style.minHeight = "";
    };
  }, [anchor, viewport]);

  return <div ref={marker} hidden />;
}
