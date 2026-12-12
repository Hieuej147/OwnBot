import { z } from "zod";
import type { ProviderId } from "./providers.ts";

export const CONTEXT_USAGE_EVENT = "ownbot.context_usage";
export const CONTEXT_COMPACTED_EVENT = "ownbot.context_compacted";

export const ContextUsageSchema = z.object({
  usedTokens: z.number().finite().nonnegative(),
  contextWindow: z.number().finite().positive(),
});
export type ContextUsage = z.infer<typeof ContextUsageSchema>;

export const ContextCompactedSchema = z.object({
  trigger: z.enum(["manual", "auto", "unknown"]),
  beforeTokens: z.number().finite().nonnegative().optional(),
  afterTokens: z.number().finite().nonnegative().optional(),
});
export type ContextCompacted = z.infer<typeof ContextCompactedSchema>;

export type CompactionCapability = "native" | "rotate" | "none";

const capability: Record<ProviderId, CompactionCapability> = {
  claude: "native", codex: "native", muse: "native",
  pi: "native", inception: "native", deepseek: "native", openrouter: "native",
  opencode: "rotate", cursor: "rotate", cline: "rotate", kimi: "rotate", devin: "rotate",
  copilot: "rotate", mistral: "rotate", hermes: "rotate", grok: "rotate", antigravity: "rotate", acp: "none",
};

export function providerCompaction(provider: ProviderId | null | undefined): CompactionCapability {
  return provider ? capability[provider] ?? "none" : "none";
}

export const CompactThreadResponseSchema = z.object({ runId: z.string().uuid(), startSeq: z.number().int().positive() });

export const ContextCompactionMarkerSchema = ContextCompactedSchema.extend({
  seq: z.number().int().positive(),
  afterMessageId: z.string().nullable(),
});
export type ContextCompactionMarker = z.infer<typeof ContextCompactionMarkerSchema>;

/** Worker-only checkpoint. Native session identifiers are never included in the history response. */
export interface ContextCompactionState {
  provider: ProviderId | "agui_remote";
  model: string | null;
  sessionId: string;
  usage: ContextUsage | null;
  lastAttemptTokens: number | null;
  pending: boolean;
  handoff: boolean;
  awaitingResult: boolean;
  ineffective: number;
  failures: number;
  remote?: { epoch: number; afterMessageId: string; summary: string };
}

export function contextCompactionWarning(state: ContextCompactionState | null): "ineffective" | "failed" | null {
  if (!state) return null;
  if (state.ineffective >= 2) return "ineffective";
  if (state.failures >= 2) return "failed";
  return null;
}
