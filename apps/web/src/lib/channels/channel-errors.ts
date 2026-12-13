import { channelProblem } from "@ownbot/client-core";
import { ApiError } from "../../api/client";

export function isNotFound(error: unknown): boolean { return error instanceof ApiError && error.status === 404; }

/** A failed channel call, in words. Without an answer from the server, retrying is safe. */
export function channelErrorText(error: unknown): string {
  if (!(error instanceof ApiError)) return "Could not reach the server. Try again.";
  const code = typeof error.body === "object" && error.body !== null && "error" in error.body ? String(error.body.error) : undefined;
  return channelProblem(error.status, code);
}
