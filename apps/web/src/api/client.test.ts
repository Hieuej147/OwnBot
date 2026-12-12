import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  ApiError,
  apiFetch,
  apiJson,
  onUnauthorized,
  configureApiClient,
  resolveUrl,
  type ApiClientConfig,
  type FetchFn,
} from "./client.ts";

const DEV_ID = "00000000-0000-0000-0000-000000000001";

const fetchMock: FetchFn = vi.fn(async (_input: string | Request | URL, _init?: RequestInit) => new Response("{}"));

let savedConfig: ApiClientConfig;

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  // A leftover dev variable must not make the client name a user.
  vi.stubEnv("VITE_DEV_USER_ID", DEV_ID);
  savedConfig = configureApiClient({});
});

afterEach(() => {
  (fetchMock as ReturnType<typeof vi.fn>).mockClear();
  configureApiClient(savedConfig);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function sentHeaders(): Headers {
  const init = (fetchMock as ReturnType<typeof vi.fn>).mock.calls[0]?.[1];
  return new Headers(init?.headers);
}

function sentUrl(): string {
  return String((fetchMock as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]);
}

// ---------------------------------------------------------------------------
// resolveUrl
// ---------------------------------------------------------------------------

describe("resolveUrl", () => {
  test("empty base returns the path unchanged (browser-relative)", () => {
    expect(resolveUrl("", "/api/bots")).toBe("/api/bots");
  });

  test("absolute base URL is prepended", () => {
    expect(resolveUrl("https://api.example.com", "/api/bots")).toBe("https://api.example.com/api/bots");
  });

  test("trailing slash on base does not produce double slash", () => {
    expect(resolveUrl("https://api.example.com/", "/api/bots")).toBe("https://api.example.com/api/bots");
  });

  test("relative base with prefix", () => {
    expect(resolveUrl("/prefix", "/api/bots")).toBe("/prefix/api/bots");
  });

  test("path without leading slash gets one added", () => {
    expect(resolveUrl("https://api.example.com", "api/bots")).toBe("https://api.example.com/api/bots");
  });

  test("query strings on path are preserved", () => {
    expect(resolveUrl("https://api.example.com", "/api/search?q=hello")).toBe(
      "https://api.example.com/api/search?q=hello",
    );
  });
});

// ---------------------------------------------------------------------------
// Default browser behaviour (backward compatibility)
// ---------------------------------------------------------------------------

describe("apiFetch default behaviour", () => {
  test.each([
    ["a Headers instance", new Headers({ "content-type": "application/json", "x-trace": "t1" })],
    ["a plain object", { "content-type": "application/json", "x-trace": "t1" }],
    ["an array of pairs", [["content-type", "application/json"], ["x-trace", "t1"]] as [string, string][]],
  ])("keeps caller headers passed as %s, sends the session cookie and never names the user", async (_label, headers) => {
    await apiFetch("/api/bots", { method: "POST", headers, body: "{}" });

    const sent = sentHeaders();
    expect(sent.get("content-type")).toBe("application/json");
    expect(sent.get("x-trace")).toBe("t1");
    expect(sent.has("x-user-id")).toBe(false);
    expect((fetchMock as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]).toMatchObject({ method: "POST", body: "{}", credentials: "same-origin" });
  });

  test("relative URL is passed through when no baseUrl is configured", async () => {
    await apiFetch("/api/bots");
    expect(sentUrl()).toBe("/api/bots");
  });
});

// ---------------------------------------------------------------------------
// Base URL configuration
// ---------------------------------------------------------------------------

describe("base URL", () => {
  test("relative path is joined with baseUrl", async () => {
    configureApiClient({ baseUrl: "https://api.example.com" });
    await apiFetch("/api/bots");
    expect(sentUrl()).toBe("https://api.example.com/api/bots");
  });

  test("absolute HTTPS string is unchanged", async () => {
    configureApiClient({ baseUrl: "https://api.example.com" });
    await apiFetch("https://other.example.com/api/bots");
    expect(sentUrl()).toBe("https://other.example.com/api/bots");
  });

  test("protocol-relative string is unchanged", async () => {
    configureApiClient({ baseUrl: "https://api.example.com" });
    await apiFetch("//other.example.com/api/bots");
    expect(sentUrl()).toBe("//other.example.com/api/bots");
  });

  test("trailing-slash base does not produce double slash", async () => {
    configureApiClient({ baseUrl: "https://api.example.com/" });
    await apiFetch("/api/bots");
    expect(sentUrl()).toBe("https://api.example.com/api/bots");
  });

  test("relative prefix base", async () => {
    configureApiClient({ baseUrl: "/prefix" });
    await apiFetch("/api/threads");
    expect(sentUrl()).toBe("/prefix/api/threads");
  });

  test("Request input is unchanged", async () => {
    configureApiClient({ baseUrl: "https://other.example.com" });
    const request = new Request("https://original.com/api/bots");
    await apiFetch(request);
    expect((fetchMock as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toBe(request);
  });

  test("URL input is unchanged", async () => {
    configureApiClient({ baseUrl: "https://other.example.com" });
    const url = new URL("https://original.com/api/bots");
    await apiFetch(url);
    expect((fetchMock as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toBe(url);
  });
});

// ---------------------------------------------------------------------------
// Injected fetch
// ---------------------------------------------------------------------------

describe("injected fetch", () => {
  test("uses the configured fetch implementation", async () => {
    const customFetch = vi.fn(async () => new Response("custom"));
    configureApiClient({ fetch: customFetch });

    const response = await apiFetch("/api/bots");

    expect(customFetch).toHaveBeenCalledTimes(1);
    expect(await response.text()).toBe("custom");
    expect((fetchMock as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Header and auth injection
// ---------------------------------------------------------------------------

describe("headers and auth injection", () => {
  test("defaultHeaders are merged into every request", async () => {
    configureApiClient({ defaultHeaders: { authorization: "Bearer tok-1", "x-custom": "v" } });
    await apiFetch("/api/bots");

    const sent = sentHeaders();
    expect(sent.get("authorization")).toBe("Bearer tok-1");
    expect(sent.get("x-custom")).toBe("v");
  });

  test("per-call headers win over defaultHeaders", async () => {
    configureApiClient({ defaultHeaders: { "x-custom": "default" } });
    await apiFetch("/api/bots", { headers: { "x-custom": "override" } });
    expect(sentHeaders().get("x-custom")).toBe("override");
  });

  test("headerProvider headers are sent", async () => {
    const provider = vi.fn(async () => ({ authorization: "Bearer dynamic-token" }));
    configureApiClient({ headerProvider: provider });

    await apiFetch("/api/bots");

    expect(provider).toHaveBeenCalledTimes(1);
    expect(sentHeaders().get("authorization")).toBe("Bearer dynamic-token");
  });

  test("headerProvider headers lose to per-call headers", async () => {
    configureApiClient({
      headerProvider: async () => ({ authorization: "Bearer provider" }),
    });
    await apiFetch("/api/bots", { headers: { authorization: "Bearer caller" } });
    expect(sentHeaders().get("authorization")).toBe("Bearer caller");
  });

  test("merge order: defaultHeaders < headerProvider < per-call", async () => {
    configureApiClient({
      defaultHeaders: { "x-level": "default", "x-only-default": "yes" },
      headerProvider: async () => ({ "x-level": "provider", "x-only-provider": "yes" }),
    });
    await apiFetch("/api/bots", { headers: { "x-level": "caller" } });

    const sent = sentHeaders();
    expect(sent.get("x-level")).toBe("caller");
    expect(sent.get("x-only-default")).toBe("yes");
    expect(sent.get("x-only-provider")).toBe("yes");
  });
});

// ---------------------------------------------------------------------------
// Abort signal
// ---------------------------------------------------------------------------

describe("abort signal", () => {
  test("abort signal is forwarded to the underlying fetch", async () => {
    const controller = new AbortController();
    const customFetch = vi.fn(async (_input: string | Request | URL, init?: RequestInit) => {
      expect(init?.signal).toBe(controller.signal);
      return new Response("ok");
    });
    configureApiClient({ fetch: customFetch });

    await apiFetch("/api/bots", { signal: controller.signal });
    expect(customFetch).toHaveBeenCalledTimes(1);
  });

  test("aborted request rejects with AbortError, not retried", async () => {
    const controller = new AbortController();
    controller.abort();
    const customFetch = vi.fn(async (_input: string | Request | URL, init?: RequestInit) => {
      init?.signal?.throwIfAborted();
      return new Response("ok");
    });
    configureApiClient({ fetch: customFetch });

    await expect(apiFetch("/api/bots", { signal: controller.signal })).rejects.toThrow();
    expect(customFetch).toHaveBeenCalledTimes(1); // No retry
  });
});

// ---------------------------------------------------------------------------
// apiJson errors
// ---------------------------------------------------------------------------

describe("apiJson errors", () => {
  test("a refusal throws ApiError with the status and the parsed body, the message unchanged", async () => {
    (fetchMock as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "invalid_endpoint_url", reason: "origin_not_allowed" }), { status: 400 }),
    );
    const error = await apiJson("/api/bots/x", { method: "PATCH" }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 400,
      body: { error: "invalid_endpoint_url", reason: "origin_not_allowed" },
      message: "PATCH /api/bots/x failed: 400",
    });
  });

  test("a body that is not JSON is null", async () => {
    (fetchMock as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      new Response("<html>bad gateway</html>", { status: 502 }),
    );
    await expect(apiJson("/api/bots")).rejects.toMatchObject({
      status: 502,
      body: null,
      message: "GET /api/bots failed: 502",
    });
  });

  test("HTTP method and path from the init are reflected in the error message", async () => {
    (fetchMock as ReturnType<typeof vi.fn>).mockResolvedValueOnce(new Response("{}", { status: 404 }));
    await expect(apiJson("/api/threads/123", { method: "DELETE" })).rejects.toMatchObject({
      message: "DELETE /api/threads/123 failed: 404",
    });
  });
});

// ---------------------------------------------------------------------------
// configureApiClient
// ---------------------------------------------------------------------------

describe("configureApiClient", () => {
  test("returns the previous configuration", () => {
    const first: ApiClientConfig = { baseUrl: "https://a.com" };
    configureApiClient(first);
    const returned = configureApiClient({ baseUrl: "https://b.com" });
    expect(returned).toBe(first);
  });
});

describe("session credentials and sign-in requests", () => {
  test("a call may choose its own credentials; the default is the same-origin session cookie", async () => {
    await apiFetch("/api/auth-config", { credentials: "omit" });
    expect((fetchMock as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]).toMatchObject({ credentials: "omit" });
  });

  test("a 401 tells every listener (the sign-in gate) until it unsubscribes; other statuses do not", async () => {
    const listener = vi.fn();
    const stop = onUnauthorized(listener);
    (fetchMock as ReturnType<typeof vi.fn>).mockResolvedValueOnce(new Response("{}", { status: 404 }));
    await apiFetch("/api/bots/x");
    expect(listener).not.toHaveBeenCalled();
    (fetchMock as ReturnType<typeof vi.fn>).mockResolvedValueOnce(new Response("{}", { status: 401 }));
    await expect(apiJson("/api/bots")).rejects.toMatchObject({ status: 401 });
    expect(listener).toHaveBeenCalledTimes(1);
    stop();
    (fetchMock as ReturnType<typeof vi.fn>).mockResolvedValueOnce(new Response("{}", { status: 401 }));
    await apiFetch("/api/bots");
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
