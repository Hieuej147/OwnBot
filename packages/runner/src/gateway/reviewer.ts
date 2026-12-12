import { REVIEW_TIMEOUT_MS, type ReviewVerdict } from "@ownbot/contracts";
import { REVIEW_INSTRUCTIONS, failedReview, parseReview, reviewPrompt, type Reviewer } from "@ownbot/core";
import type { CompleteInput } from "../executor/agent-runtime.ts";
import { logEvent } from "../logging/logger.ts";

/** Room for the verdict's JSON and a short reason. */
const REVIEW_MAX_OUTPUT_TOKENS = 400;

export interface RunReviewerInput {
  /** One short model call (AgentRuntime.complete); absent, every review fails closed. */
  complete: ((input: CompleteInput) => Promise<string>) | undefined;
  /** The person's words the run acts on, read when the first review needs them. */
  request: () => Promise<string>;
  threadId: string;
  runId: string;
  modelId?: string;
  recordLlmCall?: CompleteInput["recordLlmCall"];
  timeoutMs?: number;
}

/**
 * The run's reviewer (Approvals auto-review): one model turn per reviewed action, with the bot's
 * model, booked on the run. Fails closed: no model, an error, a timeout or an answer that is not the
 * declared verdict becomes "needs approval", never "proceed".
 */
export function createRunReviewer(input: RunReviewerInput): Reviewer {
  let request: Promise<string> | undefined;
  return async (review): Promise<ReviewVerdict> => {
    if (!input.complete) return failedReview("No reviewer model is available, so this needs approval.");
    const complete = input.complete;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const text = await Promise.race([
        (async () => {
          request ??= input.request();
          return complete({
            threadId: input.threadId,
            runId: input.runId,
            system: REVIEW_INSTRUCTIONS,
            user: reviewPrompt(review, await request),
            maxOutputTokens: REVIEW_MAX_OUTPUT_TOKENS,
            ...(input.modelId ? { modelId: input.modelId } : {}),
            ...(input.recordLlmCall ? { recordLlmCall: input.recordLlmCall } : {}),
          });
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("timeout")), input.timeoutMs ?? REVIEW_TIMEOUT_MS);
        }),
      ]);
      const verdict = parseReview(text);
      logEvent({ event: "policy.reviewed", threadId: input.threadId, runId: input.runId, verdict: verdict.verdict, failedClosed: verdict.failedClosed });
      return verdict;
    } catch (error) {
      const errorName = error instanceof Error ? error.name : "Error";
      logEvent({ event: "policy.review_failed", threadId: input.threadId, runId: input.runId, errorName });
      return failedReview("The reviewer could not be reached, so this needs approval.");
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}
