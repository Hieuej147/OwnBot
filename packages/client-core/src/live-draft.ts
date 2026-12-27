import { EventType, type BaseEvent } from "@ag-ui/client";
import type { ToolCallMessagePart } from "@assistant-ui/core";
import type { PlanActivity } from "@ownbot/contracts";
import { providerRetryChange } from "./live-retry.ts";
import { foldResumeEvents, PLAN_PART_NAME } from "./resume-fold.js";
import { isSuccessfulRunFinish } from "./run-completion.ts";
import { runStatus, toolAwaitsAnswer, type RunStatus } from "./run-status.ts";

/** What a member's running reply shows in a group before its answer is posted. */
export interface LiveDraft {
  /** The text written so far, across the run's top-level text messages. */
  text: string;
  /** The latest plan the run showed, if any (AG-UI PLAN activity). */
  plan: PlanActivity | null;
  status: RunStatus | undefined;
  visible: boolean;
  /** The run ended; its answer arrives as a group message. */
  finished: boolean;
}

/** Folds a run's streamed events into the draft a group shows while the member works. */
export function liveDraft(events: readonly BaseEvent[]): LiveDraft {
  const result = foldResumeEvents(events);
  const parts = result.content ?? [];
  const text = parts.flatMap((part) => part.type === "text" && part.text.trim() ? [part.text.trim()] : []).join("\n\n");
  const pending = parts.filter((part): part is ToolCallMessagePart => part.type === "tool-call" && part.result === undefined);
  const active = pending.at(-1);
  const thinking = parts.at(-1)?.type === "reasoning";
  const planPart = parts.find((part) => part.type === "data" && part.name === PLAN_PART_NAME);
  const plan = planPart?.type === "data" ? planPart.data as PlanActivity : null;
  let retry: string | undefined;
  for (const event of events) {
    const change = providerRetryChange(event);
    if (change !== undefined) retry = change ?? undefined;
  }
  // The fold reports a missing terminal as an error, so a running draft reads the terminal events itself.
  const terminal = events.find((event) => event.type === EventType.RUN_FINISHED || event.type === EventType.RUN_ERROR);
  const activity = { hasParts: !thinking && parts.length > 0, active, waiting: pending.some(toolAwaitsAnswer) };
  const status = terminal ? (isSuccessfulRunFinish(terminal) ? runStatus(activity, { outcome: "completed" }) : undefined)
    : runStatus(activity, { group: true, retry });
  return { text, plan, status, visible: terminal ? status !== undefined : !!(text || plan || active || thinking || retry), finished: !!terminal };
}
