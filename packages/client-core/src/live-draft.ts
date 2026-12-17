import { EventType, type BaseEvent } from "@ag-ui/client";
import { foldResumeEvents } from "./resume-fold.js";

/** What a member's running reply shows in a group before its answer is posted. */
export interface LiveDraft {
  /** The text written so far, across the run's top-level text messages. */
  text: string;
  /** The step the member is on when it is not writing. */
  step: { kind: "thinking" } | { kind: "tool"; name: string } | null;
  /** The run ended; its answer arrives as a group message. */
  finished: boolean;
}

/** Folds a run's streamed events into the draft a group shows while the member works. */
export function liveDraft(events: readonly BaseEvent[]): LiveDraft {
  const result = foldResumeEvents(events);
  const parts = result.content ?? [];
  const text = parts.flatMap((part) => part.type === "text" && part.text.trim() ? [part.text.trim()] : []).join("\n\n");
  const last = parts.at(-1);
  const step: LiveDraft["step"] = last?.type === "reasoning" ? { kind: "thinking" }
    : last?.type === "tool-call" && last.result === undefined ? { kind: "tool", name: last.toolName }
    : null;
  // The fold reports a missing terminal as an error, so a running draft reads the terminal events itself.
  const finished = events.some((event) => event.type === EventType.RUN_FINISHED || event.type === EventType.RUN_ERROR);
  return { text, step, finished };
}
