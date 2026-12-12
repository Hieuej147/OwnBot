import type { BeginRunRefusal } from "@ownbot/db";

/**
 * The request was refused before anything of it was written: it answers
 * interrupts it may not answer, or it does not answer the pending ones.
 */
export class RunRefusedError extends Error {
  constructor(readonly reason: Exclude<BeginRunRefusal, "thread_busy">) {
    super(`run refused: ${reason}`);
    this.name = "RunRefusedError";
  }
}

/**
 * The executor's frame gate refused a frame of the runtime: it would write
 * outside the run (a message id of the thread, a call of another run), with a role a run may not
 * write, or past the run's limits. The run fails; nothing of the frame is written.
 */
export class FrameRefusedError extends Error {
  constructor(readonly reason: string) {
    super(`frame refused: ${reason}`);
    this.name = "FrameRefusedError";
  }
}

export function errorInfo(error: unknown): { errorName: string; stack?: string } {
  return {
    errorName: error instanceof Error ? error.name : "Error",
    stack: error instanceof Error ? error.stack : undefined,
  };
}
