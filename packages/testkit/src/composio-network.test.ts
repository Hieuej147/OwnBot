import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { createComposioClient } from "@ownbot/adapters";
import { type ComposioEmulator, startComposioEmulator } from "./composio-emulator.ts";

/**
 * The SDK takes no fetch (`createFetchTransport` in @composio/core src/composio.ts is hard-wired to
 * globalThis.fetch), so guardedFetch cannot be put under it; this proves where it goes instead. Every
 * request is seen here, and only the emulator's are let through. NODE_ENV is not "test" while this
 * runs: the SDK sends no telemetry under "test", which would prove nothing.
 */

const API_KEY = "ak_network_sentinel_key";
const signal = new AbortController().signal;

describe("what the Composio SDK contacts", () => {
  let emulator: ComposioEmulator;
  let other: ComposioEmulator;
  let seen: Array<{ url: string; headers: Headers }>;
  const realFetch = globalThis.fetch;
  const nodeEnv = process.env.NODE_ENV;

  beforeAll(async () => {
    emulator = await startComposioEmulator({ tools: [{ slug: "GMAIL_SEND", toolkit: "gmail" }] });
    other = await startComposioEmulator();
  });

  afterAll(async () => {
    await emulator.close();
    await other.close();
  });

  beforeEach(() => {
    seen = [];
    process.env.NODE_ENV = "development";
    vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      seen.push({ url, headers: new Headers(input instanceof Request ? input.headers : init?.headers) });
      const { origin } = new URL(url);
      if (origin !== emulator.origin && origin !== other.origin) throw new TypeError("left the machine");
      return realFetch(input, init);
    });
  });

  afterEach(() => {
    emulator.redirectAll(null);
    emulator.failPath(null);
    vi.unstubAllGlobals();
    process.env.NODE_ENV = nodeEnv;
  });

  test("every operation, a failed one too, contacts the base URL and nothing else: no telemetry, no version check", async () => {
    const client = createComposioClient({ apiKey: API_KEY, baseUrl: emulator.url });
    const userId = "user-1";

    const { redirectUrl } = await client.beginConnect({ userId, toolkit: "gmail", callbackUrl: "https://ownbot.example/api/connections/composio/callback", signal });
    expect(redirectUrl).toMatch(/^https:\/\/connect\.composio\.example\//);
    const { sessionUri, accountId } = emulator.verifierSession({ userId, toolkit: "gmail" });
    await expect(client.completeConnect({ userId, sessionUri, signal })).resolves.toEqual({ connectedAccountId: accountId, toolkit: "gmail" });
    await expect(client.accountIsActive({ userId, toolkit: "gmail", connectedAccountId: accountId, signal })).resolves.toBe(true);
    await expect(client.listTools({ toolkit: "gmail", limit: 250, signal })).resolves.toMatchObject({ tools: { length: 1 }, complete: true });
    const executed = await client.executeTool({ slug: "GMAIL_SEND", userId, connectedAccountId: accountId, args: { q: "tiếng Việt" }, signal });
    expect(executed.successful).toBe(true);
    expect(emulator.executions.at(-1)).toMatchObject({ userId, connectedAccountId: accountId, args: { q: "tiếng Việt" } });
    await client.deleteAccount({ connectedAccountId: accountId, signal });
    // A deleted account answers 404, and that counts as deleted; a failure reaches the error telemetry path.
    await client.deleteAccount({ connectedAccountId: accountId, signal });
    await expect(client.completeConnect({ userId, sessionUri, signal })).rejects.toThrow("composio request failed: not_found");

    // The SDK's telemetry is one singleton: this instance only waits for what it may have queued.
    const { Composio } = await import("@composio/core");
    await new Composio({ apiKey: API_KEY, baseURL: emulator.url, allowTracking: false, disableVersionCheck: true }).flush();

    expect(seen.length).toBeGreaterThanOrEqual(8);
    expect(new Set(seen.map(({ url }) => new URL(url).origin))).toEqual(new Set([emulator.origin]));
    expect(seen.every(({ headers }) => headers.get("x-api-key") === API_KEY)).toBe(true);
    expect(process.env.TELEMETRY_DISABLED).toBe("true");
  });

  test("the router's meta paths are never used: the session only authorizes", async () => {
    const client = createComposioClient({ apiKey: API_KEY, baseUrl: emulator.url });
    await client.listTools({ toolkit: "gmail", limit: 250, signal });
    await client.executeTool({ slug: "GMAIL_SEND", userId: "user-1", connectedAccountId: "ca_1", args: { q: "x" }, signal });
    await client.beginConnect({ userId: "user-1", toolkit: "gmail", callbackUrl: "https://ownbot.example/api/connections/composio/callback", signal });
    const session = emulator.requests.filter((request) => request.path.endsWith("/tool_router/session")).at(-1);
    expect(session?.body).toMatchObject({ manage_connections: { enable: false }, search: { enable: false }, execute: { enable_multi_execute: false } });
    const routerPaths = seen.map(({ url }) => new URL(url).pathname).filter((path) => path.includes("tool_router"));
    expect(routerPaths.every((path) => /\/tool_router\/session(\/[^/]+\/link)?$/.test(path))).toBe(true);
  });

  test("a link that is not https or Composio's own is refused", async () => {
    const client = createComposioClient({ apiKey: API_KEY, baseUrl: emulator.url });
    for (const link of ["http://connect.evil.example/link", "javascript:alert(1)", "https://user:pass@connect.composio.example/link"]) {
      emulator.setLinkUrl(link);
      await expect(client.beginConnect({ userId: "u", toolkit: "gmail", callbackUrl: "https://ownbot.example/cb", signal })).rejects.toThrow("composio request failed: invalid_response");
    }
    emulator.setLinkUrl(null);
  });

  test("a failed request says a fixed code, never what was sent or answered", async () => {
    const client = createComposioClient({ apiKey: API_KEY, baseUrl: emulator.url });
    emulator.failPath(/complete_auth$/, 500);
    const failed = await client.completeConnect({ userId: "u", sessionUri: "https://session.example/sentinel", signal }).catch((error: Error) => error);
    expect(String(failed)).toBe("ComposioRequestError: composio request failed: unavailable");
  });

  // Known limit, reported with B-1: without a fetch of our own a redirect cannot be refused. The SDK's
  // client follows it by hand and withdraws the key at the origin change.
  test("a redirect from the base URL to another host does not carry the key", async () => {
    const client = createComposioClient({ apiKey: API_KEY, baseUrl: emulator.url });
    emulator.redirectAll(`${other.origin}/elsewhere`);
    await expect(client.listTools({ toolkit: "gmail", limit: 1, signal })).rejects.toThrow();
    const away = seen.filter(({ url }) => new URL(url).origin === other.origin);
    expect(away.length).toBeGreaterThan(0);
    expect(away.every(({ headers }) => !headers.has("x-api-key"))).toBe(true);
    expect(other.requests.every((request) => request.headers["x-api-key"] === undefined)).toBe(true);
  });
});
