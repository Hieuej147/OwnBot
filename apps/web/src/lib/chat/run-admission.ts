/** A send the server refused before the run began: nothing of it became a message. */
export class RunNotAdmittedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "RunNotAdmittedError";
  }
}

/** A send that failed before its first event, with no way to tell whether the server kept it. */
export class RunAdmissionUnknownError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "RunAdmissionUnknownError";
  }
}
