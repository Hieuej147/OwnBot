import { describe, expect, test } from "vitest";
import { ApiError } from "../../api/client";
import { creatableProviders, endpointUrlError, runtimeOf, sameRuntime } from "./bot-runtime";

const refusal = (body: unknown, status = 400) => new ApiError(`PATCH /api/bots/x failed: ${status}`, status, body);

describe("bot runtime", () => {
  test("creatableProviders offers the ready providers, all of them when the host cannot tell, nothing while loading", () => {
    expect(creatableProviders(undefined)).toBeUndefined();
    expect(creatableProviders([{ id: "claude", status: "signed_out" }, { id: "codex", status: "ready" }, { id: "pi", status: "ready" }]))
      .toEqual({ ids: ["codex", "pi"], known: true });
    expect(creatableProviders([{ id: "claude", status: "not_installed" }, { id: "codex", status: "unavailable" }])).toEqual({ ids: [], known: true });
    expect(creatableProviders([{ id: "claude", status: "unavailable" }, { id: "codex", status: "unavailable" }])).toEqual({ ids: ["claude", "codex"], known: false });
  });

  test("runtimeOf: CLI carries the provider; an external agent's URL is trimmed", () => {
    expect(runtimeOf("cli", "https://ignored.example/", "pi")).toEqual({ kind: "cli", provider: "pi" });
    expect(runtimeOf("agui_remote", "  http://127.0.0.1:8123/ "))
      .toEqual({ kind: "agui_remote", endpointUrl: "http://127.0.0.1:8123/" });
    const secret = { secretId: "00000000-0000-4000-8000-000000000001", secretHeader: "X-Api-Key" };
    expect(runtimeOf("agui_remote", "https://a.example/", null, secret)).toEqual({ kind: "agui_remote", endpointUrl: "https://a.example/", ...secret });
  });

  test("sameRuntime compares the kind and, for an external agent, the URL and saved key", () => {
    const remote = { kind: "agui_remote", endpointUrl: "https://a.example/" } as const;
    expect(sameRuntime({ kind: "cli", provider: null }, { kind: "cli", provider: null })).toBe(true);
    expect(sameRuntime({ kind: "cli", provider: null }, { kind: "cli", provider: "pi" })).toBe(false);
    expect(sameRuntime(remote, { ...remote })).toBe(true);
    expect(sameRuntime(remote, { kind: "agui_remote", endpointUrl: "https://b.example/" })).toBe(false);
    expect(sameRuntime(remote, { kind: "cli", provider: null })).toBe(false);
    // A saved key counts as part of the runtime: adding, removing or re-heading it is a change.
    const keyed = { ...remote, secretId: "00000000-0000-4000-8000-000000000001", secretHeader: "Authorization" };
    expect(sameRuntime(remote, { ...remote, secretId: null, secretHeader: null })).toBe(true);
    expect(sameRuntime(remote, keyed)).toBe(false);
    expect(sameRuntime(keyed, { ...keyed, secretHeader: "X-Api-Key" })).toBe(false);
    expect(sameRuntime({ kind: "cli", provider: null }, remote)).toBe(false);
  });

  test.each([
    ["origin_not_allowed", "The server's operator has not allowed this address. Ask them to add its origin."],
    ["invalid_url", "Enter a full URL, like https://agent.example.com/."],
    ["scheme_not_allowed", "Use an https:// URL. A plain http:// address works only when the server's operator allows it."],
    ["credentials_not_allowed", "Leave the user name and password out of the URL: put the key in the Key field."],
    ["fragment_not_allowed", "Remove the part of the URL after #."],
    ["address_not_allowed", "This address is on a private network or can never be called. The server's operator can allow a local agent."],
    ["too_long", "This URL is too long."],
  ])("endpointUrlError describes the server's reason %j", (reason, message) => {
    expect(endpointUrlError(refusal({ error: "invalid_endpoint_url", reason }))).toBe(message);
  });

  test("an unknown reason, even an Object.prototype key, gets the fixed fallback", () => {
    for (const reason of ["something_new", "constructor", "__proto__", 42]) {
      expect(endpointUrlError(refusal({ error: "invalid_endpoint_url", reason }))).toBe("The server refused this URL.");
    }
  });

  test("anything else is not a URL error", () => {
    expect(endpointUrlError(refusal({ error: "invalid_body" }))).toBeNull();
    expect(endpointUrlError(refusal({ error: "invalid_endpoint_url", reason: "invalid_url" }, 409))).toBeNull();
    expect(endpointUrlError(refusal(null))).toBeNull();
    expect(endpointUrlError(new Error("network"))).toBeNull();
    expect(endpointUrlError("text")).toBeNull();
  });
});
