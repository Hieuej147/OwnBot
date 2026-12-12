import { describe, expect, test } from "vitest";
import { ApiError } from "../../api/client.ts";
import { CONNECTION_FAILED, CONNECTOR_ERROR, connectionFailureMessage, connectorErrorMessage } from "./connector-text.ts";

describe("connector messages", () => {
  test.each([
    [409, { error: "secret_in_use" }, "This secret is in use"],
    [409, { error: "secret_limit" }, "Secret limit reached"],
    [400, { error: "invalid_body", issues: [{ path: "name", message: "upstream sentinel" }] }, "Enter a valid name"],
    [400, { error: "invalid_endpoint_url", reason: "origin_not_allowed" }, "This address is not allowed"],
  ])("uses fixed actionable text for %s %j", (status, body, message) => {
    const text = connectorErrorMessage(new ApiError("upstream sentinel", status, body));
    expect(text).toContain(message);
    expect(text).not.toContain("upstream sentinel");
  });

  test("never shows unexpected upstream content", () => {
    expect(connectorErrorMessage(new ApiError("upstream sentinel", 502, { error: "upstream sentinel" }))).toBe(CONNECTOR_ERROR);
    expect(connectorErrorMessage(new Error("upstream sentinel"))).toBe(CONNECTOR_ERROR);
    expect(connectionFailureMessage("upstream sentinel")).toBe(CONNECTION_FAILED);
  });
});
