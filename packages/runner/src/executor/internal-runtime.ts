import type { InternalEvent } from "@ownbot/contracts";
import { createAgUiMapper } from "../agui/mapper.ts";
import type { AgentRuntime, CompleteInput, RunInput, TitleInput } from "./agent-runtime.ts";

export type EventSink = (event: InternalEvent) => void | Promise<void>;

/** A runtime written against OwnBot's internal events; framesOf makes it an AgentRuntime. */
export interface InternalRuntime {
  run(input: RunInput, events: EventSink): Promise<void>;
  /** As AgentRuntime.title. */
  title?(input: TitleInput): Promise<string>;
  /** As AgentRuntime.complete. */
  complete?(input: CompleteInput): Promise<string>;
}

const TERMINAL_EVENTS: ReadonlySet<InternalEvent["type"]> = new Set([
  "run.completed",
  "run.interrupted",
  "run.failed",
  "run.cancelled",
]);

/** An internal-event runtime as an AgentRuntime: its events mapped to AG-UI frames, one mapper per run. */
export function framesOf(runtime: InternalRuntime): AgentRuntime {
  return {
    async run(input, frames) {
      const mapper = createAgUiMapper();
      await runtime.run(input, async (event) => {
        const mapped = mapper.map(event);
        // The mapper closes what is still open ahead of a terminal; the executor closes it itself,
        // in the terminal's own write, so only the terminal frame goes on.
        for (const frame of TERMINAL_EVENTS.has(event.type) ? mapped.slice(-1) : mapped) await frames(frame);
      });
    },
    ...(runtime.title ? { title: runtime.title.bind(runtime) } : {}),
    ...(runtime.complete ? { complete: runtime.complete.bind(runtime) } : {}),
  };
}
