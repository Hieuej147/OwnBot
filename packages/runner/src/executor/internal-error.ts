import { logEvent } from "../logging/logger.ts";
import { loggableErrorMessage, stackFrames } from "../logging/redact.ts";

/**
 * Logs a run that failed with code "internal" — the only place its cause goes. This is a
 * deliberate exception to logging metadata only: a programming error needs its message and stack
 * to be fixed. The message passes loggableErrorMessage (and the logger's redaction); the stack
 * keeps frames only.
 */
export function logInternalError(entry: {
  threadId: string;
  runId: string;
  errorName: string;
  message: string;
  stack?: string;
}): void {
  logEvent({
    event: "run.internal_error",
    threadId: entry.threadId,
    runId: entry.runId,
    errorName: entry.errorName,
    message: loggableErrorMessage(entry.message),
    stack: stackFrames(entry.stack),
  });
}
