import { contextCompactionWarning, type ContextCompacted, type ContextCompactionState, type ContextUsage } from "@ownbot/contracts";

export interface RunContextCompaction {
  manual: boolean;
  state: ContextCompactionState | null;
  confirmed(marker: ContextCompacted, state: ContextCompactionState | null, rotation: boolean): Promise<void>;
  finish(state: ContextCompactionState | null, sample: ContextUsage | null): void;
}

export function newContextState(provider: ContextCompactionState["provider"], model: string | null, sessionId: string): ContextCompactionState {
  return {
    provider, model, sessionId, usage: null, lastAttemptTokens: null, pending: false,
    handoff: false, awaitingResult: false, ineffective: 0, failures: 0,
  };
}

export function contextGrew(state: ContextCompactionState): boolean {
  if (state.lastAttemptTokens === null) return !state.awaitingResult;
  const sample = state.usage;
  return !!sample && sample.usedTokens - state.lastAttemptTokens >= Math.max(1024, 0.05 * sample.contextWindow);
}

export function observeContext(state: ContextCompactionState, usage: ContextUsage | null, rotates: boolean): ContextCompactionState {
  const next = { ...state, usage, pending: false };
  if (!usage) return next;
  const share = usage.usedTokens / usage.contextWindow;
  if (next.awaitingResult) {
    next.awaitingResult = false;
    next.lastAttemptTokens = usage.usedTokens;
    if (rotates) next.ineffective = share >= 0.7 ? next.ineffective + 1 : 0;
  }
  next.pending = rotates && share >= 0.8 && contextGrew(next) && !contextCompactionWarning(next);
  return next;
}

export function failedRotation(state: ContextCompactionState): ContextCompactionState {
  return {
    ...state, lastAttemptTokens: state.usage?.usedTokens ?? state.lastAttemptTokens,
    awaitingResult: false, pending: false, failures: state.failures + 1, ineffective: 0,
  };
}
