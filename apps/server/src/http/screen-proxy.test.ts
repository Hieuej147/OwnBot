import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { PassThrough } from "node:stream";
import { expect, test, vi } from "vitest";
import { relayScreenSocket } from "../../../../packages/contracts/src/screen-relay.node.ts";
import { signScreenToken } from "../../../../packages/contracts/src/screen-token.node.ts";
import { createScreenProxy, readScreenListener } from "./screen-proxy.ts";

const sandbox = { provider: "docker", deployment: "production", supervisorUrl: "http://127.0.0.1:4300" };
const production = {
  NODE_ENV: "production",
  BETTER_AUTH_URL: "https://app.example.com",
  SANDBOX_SCREEN_KEY: "s".repeat(32),
};

vi.mock("../../../../packages/contracts/src/screen-relay.node.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../../packages/contracts/src/screen-relay.node.ts")>();
  const relay: typeof relayScreenSocket = (_request, socket, _head, _destination, _authorization, signal, beforeConnect) => {
    signal?.addEventListener("abort", () => socket.destroy(), { once: true });
    void beforeConnect?.().then(() => socket.emit("connected"));
  };
  return { ...original, relayScreenSocket: relay };
});

test("production screen configuration requires the HTTPS app origin", () => {
  expect(readScreenListener({ ...production, SANDBOX_SCREEN_ORIGIN: "https://app.example.com" }, sandbox))
    .toMatchObject({ settings: { origin: "https://app.example.com" }, port: 4301 });
  for (const origin of [undefined, "https://screen.example.com", "https://app.example.com:444", "https://app.example.com."]) {
    expect(() => readScreenListener({ ...production, SANDBOX_SCREEN_ORIGIN: origin }, sandbox)).toThrow(/HTTPS.*app origin/);
  }
  expect(() => readScreenListener({ ...production, BETTER_AUTH_URL: undefined, SANDBOX_SCREEN_ORIGIN: "https://app.example.com" }, sandbox))
    .toThrow(/HTTPS.*app origin/);
  expect(() => readScreenListener({ ...production, OWNBOT_PUBLIC_URL: "https://other.example.com", SANDBOX_SCREEN_ORIGIN: "https://app.example.com" }, sandbox))
    .toThrow(/HTTPS.*app origin/);
  expect(() => readScreenListener({ ...production, BETTER_AUTH_URL: "http://localhost:4301", SANDBOX_SCREEN_ORIGIN: "http://localhost:4301" }, sandbox))
    .toThrow(/HTTPS.*app origin/);
});

test("development screen configuration retains loopback HTTP", () => {
  expect(readScreenListener({ SANDBOX_SCREEN_KEY: production.SANDBOX_SCREEN_KEY }, sandbox))
    .toMatchObject({ settings: { origin: "http://127.0.0.1:4301" } });
});

test("the same-origin noVNC relay keeps an opaque sandbox and rejects a non-opaque WebSocket Origin", async () => {
  const origin = "https://app.example.com";
  const { settings } = readScreenListener({ ...production, SANDBOX_SCREEN_ORIGIN: origin }, sandbox)!;
  const canRelay = vi.fn(async () => false);
  const { server } = createScreenProxy(settings, canRelay);
  const writeHead = vi.fn(() => ({ end: vi.fn() }));
  server.emit("request", { url: "/screen/invalid/embed.html", method: "GET" }, { writeHead });
  await vi.waitFor(() => expect(writeHead).toHaveBeenCalledExactlyOnceWith(404, expect.objectContaining({
    "content-security-policy": expect.stringContaining("sandbox allow-scripts allow-pointer-lock;"),
    "referrer-policy": "no-referrer",
  })));

  const token = signScreenToken(settings.key, {
    purpose: "relay", mode: "view", userId: crypto.randomUUID(), botId: crypto.randomUUID(), generation: 1,
    sessionId: crypto.randomUUID(), instance: "a".repeat(64), ownerKey: "b".repeat(64), expiresAt: Date.now() + 30_000,
  });
  const socket = { on: vi.fn(), end: vi.fn() };
  const upgrade = (origin: string) => server.emit("upgrade", {
    url: `/screen/${token}/websockify`, headers: { origin },
  }, socket, Buffer.alloc(0));
  upgrade(origin);
  expect(socket.end).toHaveBeenCalledOnce();
  expect(canRelay).not.toHaveBeenCalled();
  upgrade("null");
  expect(canRelay).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(socket.end).toHaveBeenCalledTimes(2));
});

test("parity revokes a connected terminal and audits its close", async () => {
  const key = production.SANDBOX_SCREEN_KEY;
  const audit = vi.fn<NonNullable<Parameters<typeof createScreenProxy>[2]>["audit"]>(async () => {});
  const canRelay = vi.fn(async () => true);
  const proxy = createScreenProxy({
    key, origin: "http://127.0.0.1", deployment: sandbox.deployment,
    supervisorUrl: sandbox.supervisorUrl,
  }, canRelay, { origins: [], audit });
  const token = signScreenToken(key, {
    purpose: "terminal", userId: "11111111-1111-4111-8111-111111111111", botId: "22222222-2222-4222-8222-222222222222",
    sessionId: "33333333-3333-4333-8333-333333333333", generation: 1,
    ownerKey: "4".repeat(64), instance: "5".repeat(64), expiresAt: Date.now() + 10_000,
  });
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const socket = new PassThrough();
  try {
    const connected = once(socket, "connected");
    proxy.server.emit("upgrade", {
      method: "GET", url: `/screen/${token}/terminal`, headers: {
        upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-protocol": "binary",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      },
    } as IncomingMessage, socket, Buffer.alloc(0));
    await connected;
    const closed = once(socket, "close");
    canRelay.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(canRelay).toHaveBeenCalledTimes(2);
    await closed;
    await proxy.close();
    expect(audit.mock.calls.map((call) => call[1])).toEqual(["open", "close"]);
  } finally {
    socket.destroy();
    await proxy.close();
    vi.useRealTimers();
  }
});
