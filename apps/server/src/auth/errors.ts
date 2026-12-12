/**
 * A request refused before any route ran: no valid session (401), a person with no role or a
 * non-admin on an admin route (403), or a state-changing request from an origin that is not
 * trusted (403). Mapped in http/errors.ts.
 */
export type AuthRequestErrorCode = "unauthorized" | "forbidden" | "origin_refused";

export class AuthRequestError extends Error {
  constructor(readonly code: AuthRequestErrorCode) {
    super(code);
    this.name = "AuthRequestError";
  }
}
