import type { RunStatus } from "@ownbot/contracts";

/**
 * The run state machine, ported from rakazo packages/core/src/run-state.ts.
 * A status not listed as a target of `from` cannot follow it; completed and cancelled are final,
 * failed may only be queued again (retry). waiting_input -> completed is how an interrupted run is
 * closed once a new run resumes it (AG-UI interrupts: the resume is a new run).
 */
const ALLOWED: Record<RunStatus, readonly RunStatus[]> = {
  queued: ["leased", "cancelled"],
  leased: ["running", "queued", "cancelled"],
  running: ["waiting_input", "waiting_takeover", "completed", "failed", "cancelled", "leased"],
  waiting_input: ["queued", "leased", "completed", "cancelled"],
  waiting_takeover: ["queued", "leased", "cancelled"],
  completed: [],
  failed: ["queued"],
  cancelled: [],
};

/**
 * Statuses a run may be created with. Creating a run is not a transition: the in-process executor
 * inserts `running`, a queue worker inserts `queued`.
 */
export const INITIAL_RUN_STATUSES = ["queued", "running"] as const satisfies readonly RunStatus[];

export class IllegalRunTransitionError extends Error {
  readonly from: RunStatus;
  readonly to: RunStatus;

  constructor(from: RunStatus, to: RunStatus) {
    super(`illegal run transition ${from} -> ${to}`);
    this.name = "IllegalRunTransitionError";
    this.from = from;
    this.to = to;
  }
}

export function canTransition(from: RunStatus, to: RunStatus): boolean {
  return ALLOWED[from].includes(to);
}

export function assertTransition(from: RunStatus, to: RunStatus): void {
  if (!canTransition(from, to)) throw new IllegalRunTransitionError(from, to);
}

/** The statuses `to` may be reached from: the `from` set of a compare-and-set update. */
export function transitionSources(to: RunStatus): RunStatus[] {
  return (Object.keys(ALLOWED) as RunStatus[]).filter((from) => canTransition(from, to));
}
