export const COMPUTER_WAIT_MS = 130_000;
export const COMPUTER_OPERATION_CAPACITY = 4;

export function parseComputerSessionLimit(value: string | undefined): number {
  if (value === undefined || value === "") return 3;
  if (!/^[1-8]$/.test(value)) throw new Error("SANDBOX_MAX_SESSIONS must be an integer from 1 to 8");
  return Number(value);
}

export const COMPUTER_SESSION_POLICY = {
  interactive: { capacity: "cli", limit: (total: number) => total, waitMs: COMPUTER_WAIT_MS },
  background: { capacity: "cli", limit: (total: number) => Math.max(1, total - 1), waitMs: Infinity },
  operation: { capacity: "operation", limit: () => COMPUTER_OPERATION_CAPACITY, waitMs: 0 },
} as const;

export type ComputerSessionLane = keyof typeof COMPUTER_SESSION_POLICY;
export type ComputerSessionCapacity = typeof COMPUTER_SESSION_POLICY[ComputerSessionLane]["capacity"];

export function computerTurnLane(source: {
  initiator?: "person" | "routine" | "bot"; backgroundWork?: boolean; continuesRoutine?: boolean;
}): Exclude<ComputerSessionLane, "operation"> {
  return source.backgroundWork || source.continuesRoutine || source.initiator === "routine" || source.initiator === "bot"
    ? "background" : "interactive";
}

export function canAdmitComputerSession(
  lane: ComputerSessionLane,
  sessions: readonly { lane: ComputerSessionLane; leaseUntil: Date }[],
  now: Date,
  cliLimit: number,
  shared: boolean,
): boolean {
  const live = sessions.filter((session) => session.leaseUntil > now);
  if (!shared) return live.length === 0;
  const policy = COMPUTER_SESSION_POLICY[lane];
  const capacity = policy.capacity === "cli" ? cliLimit : COMPUTER_OPERATION_CAPACITY;
  return live.filter((entry) => COMPUTER_SESSION_POLICY[entry.lane].capacity === policy.capacity).length < capacity &&
    live.filter((entry) => entry.lane === lane).length < policy.limit(cliLimit);
}
