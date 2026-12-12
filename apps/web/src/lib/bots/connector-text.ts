import { ApiError } from "../../api/client";

export const CONNECTOR_ERROR = "Something went wrong. Details are in the server log.";

const REFUSALS: Readonly<Record<string, string>> = {
  mcp_slug_taken: "This server slug is already in use. Choose another slug.",
  mcp_server_limit: "Server limit reached. Remove a server before adding another.",
  secret_name_taken: "This secret name is already in use. Choose another name.",
  secret_limit: "Secret limit reached. Remove a secret before adding another.",
  secret_in_use: "This secret is in use. Remove it from its servers before deleting it.",
  bot_archived: "This bot is archived. Restore it before changing connectors.",
  app_not_allowed: "This app is not allowed. Ask the server operator to enable it.",
  invalid_body: "Check the name and other fields and try again.",
};

const ORIGIN_ERROR = "This address is not allowed. Ask the server operator to allow its origin.";
const ENDPOINT_ERRORS: Readonly<Record<string, string>> = {
  origin_not_allowed: ORIGIN_ERROR,
  address_not_allowed: "This address cannot be used. Choose another server address.",
  invalid_url: "Enter a valid server URL.",
  too_long: "The server URL is too long.",
  scheme_not_allowed: "Use an HTTP or HTTPS server URL.",
  credentials_not_allowed: "Remove credentials from the server URL and choose a secret instead.",
  query_not_allowed: "Remove the query string from the server URL.",
  fragment_not_allowed: "Remove the fragment from the server URL.",
};

/** Only fixed messages for known OwnBot refusals; never display a response's text. */
export function connectorErrorMessage(error: unknown): string {
  if (!(error instanceof ApiError) || !error.body || typeof error.body !== "object") return CONNECTOR_ERROR;
  const body = error.body as Record<string, unknown>;
  if (error.status === 400 && body.error === "invalid_body" && Array.isArray(body.issues) && body.issues.some((issue: unknown) =>
    typeof issue === "object" && issue !== null && "path" in issue && (issue.path === "name" || (Array.isArray(issue.path) && issue.path[0] === "name")),
  )) return "Enter a valid name.";
  if (error.status === 400 && body.error === "invalid_endpoint_url" && typeof body.reason === "string" && Object.hasOwn(ENDPOINT_ERRORS, body.reason)) return ENDPOINT_ERRORS[body.reason]!;
  if ((error.status === 400 || error.status === 409) && typeof body.error === "string" && Object.hasOwn(REFUSALS, body.error)) return REFUSALS[body.error]!;
  return CONNECTOR_ERROR;
}

/** A Test connection or tool listing that could not reach the server: the same fixed text, whatever it was. */
export const CONNECTION_FAILED = "Could not connect. Something went wrong; details are in the server log.";

export function connectionFailureMessage(reason: string): string {
  return Object.hasOwn(ENDPOINT_ERRORS, reason) ? ENDPOINT_ERRORS[reason]! : CONNECTION_FAILED;
}

export const ENDPOINT_CREDENTIALS_ERROR = "Leave any user name, password and query string out of the URL: pick a secret instead.";

export const SLUG_RULES =
  "1 to 24 lower-case letters, digits, - or _. It starts with a letter or digit, does not end with _ and has no __. It cannot change later.";
