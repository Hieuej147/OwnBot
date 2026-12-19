/** Run-scoped holds for tools that share a piece of the computer. */
export const COMPUTER_RESOURCE_POLICY = {
  desktop: {
    idleMs: 120_000,
    waitMs: { interactive: 5_000, background: 60_000 },
    inUseAdvice: "Keep working without the browser, use web search or fetch, or try again later.",
  },
} as const;

export type ComputerResource = keyof typeof COMPUTER_RESOURCE_POLICY;
export type ComputerResourceLane = keyof (typeof COMPUTER_RESOURCE_POLICY)[ComputerResource]["waitMs"];

export function computerResourceWaitMs(resource: ComputerResource, lane: ComputerResourceLane, remainingMs: number): number {
  return Math.min(COMPUTER_RESOURCE_POLICY[resource].waitMs[lane], Math.max(0, remainingMs));
}

export function computerResourceIdle(resource: ComputerResource, lastUsedAt: Date, now: Date): boolean {
  return now.getTime() - lastUsedAt.getTime() >= COMPUTER_RESOURCE_POLICY[resource].idleMs;
}
