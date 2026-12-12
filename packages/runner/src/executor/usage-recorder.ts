import type { UsageRecordInput } from "@ownbot/db";
import { logEvent } from "../logging/logger.ts";
import type { LlmCallUsage, RunUsage } from "./agent-runtime.ts";

/** How long a run waits for its usage row before moving on (the write itself keeps going). */
export const USAGE_WRITE_TIMEOUT_MS = 2_000;

export type UsageWriter = (record: UsageRecordInput) => Promise<void>;

export interface UsageRecorderOptions {
  write: UsageWriter;
  /** The run the calls belong to; bot and thread come from the server, never from the client. */
  run: { userId: string; botId: string; threadId: string; runId: string };
  timeoutMs?: number;
}

/**
 * Builds RunInput.recordLlmCall: writes one "llm_call" row per call. A failed or slow write never
 * fails or holds up the run: it is logged as metadata only (never content) and the run goes on.
 */
export function createUsageRecorder(
  options: UsageRecorderOptions,
): (call: LlmCallUsage) => Promise<void> {
  const record = boundedWriter(options);
  return (call) =>
    record({
      ...options.run,
      source: "llm_call",
      provider: call.provider,
      model: call.model,
      inputTokens: call.inputTokens,
      outputTokens: call.outputTokens,
      costUsd: call.costUsd,
      usageMissing: call.inputTokens === null && call.outputTokens === null,
    });
}

/** Longest provider or model label kept from a remote agent, in code points. */
const REMOTE_LABEL_MAX_LENGTH = 200;

/** A label a remote reported: control characters dropped, cut short; `fallback` when nothing is left. */
function remoteLabel(value: string | undefined, fallback: string): string {
  const kept = Array.from((value ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim()).slice(0, REMOTE_LABEL_MAX_LENGTH).join("");
  return kept.length > 0 ? kept : fallback;
}

/** A token count a remote reported, when it fits the ledger (a non-negative 32-bit integer); else null. */
function tokenCount(value: number | undefined): number | null {
  return value !== undefined && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647 ? value : null;
}

/**
 * Builds RunInput.recordRunUsage: one "run" row per entry the remote reported with its terminal
 * (provider "remote" and model "unknown" when it named none; no cost: OwnBot has no price for a
 * remote agent), or one usage_missing row when it reported none. Writes like createUsageRecorder.
 */
export function createRunUsageRecorder(
  options: UsageRecorderOptions,
): (usage: readonly RunUsage[] | null) => Promise<void> {
  const record = boundedWriter(options);
  return async (usage) => {
    const entries = usage && usage.length > 0 ? usage : [{}];
    for (const entry of entries) {
      const inputTokens = tokenCount(entry.inputTokens);
      const outputTokens = tokenCount(entry.outputTokens);
      await record({
        ...options.run,
        source: "run",
        provider: remoteLabel(entry.provider, "remote"),
        model: remoteLabel(entry.model, "unknown"),
        inputTokens,
        outputTokens,
        costUsd: null,
        usageMissing: inputTokens === null && outputTokens === null,
      });
    }
  };
}

/** Writes one row, waiting at most the timeout; a failure or timeout is logged, never thrown. */
function boundedWriter(options: UsageRecorderOptions): (record: UsageRecordInput) => Promise<void> {
  const { write, run } = options;
  const timeoutMs = options.timeoutMs ?? USAGE_WRITE_TIMEOUT_MS;

  const logFailure = (reason: "error" | "timeout", errorName?: string): void => {
    logEvent({ event: "usage.write_failed", threadId: run.threadId, runId: run.runId, reason, errorName });
  };

  return async (record) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    // Promise.resolve().then(): a writer that throws synchronously still becomes a rejection.
    const written = Promise.resolve()
      .then(() => write(record))
      .then(
        () => "written" as const,
        (error: unknown) => {
          logFailure("error", error instanceof Error ? error.name : "Error");
          return "failed" as const;
        },
      );
    try {
      if ((await Promise.race([written, timedOut])) === "timeout") logFailure("timeout");
    } finally {
      clearTimeout(timer);
    }
  };
}
