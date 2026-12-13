/// <reference lib="es2024.promise" />

import { MOBILE_SIGN_IN_RETURN } from "@ownbot/contracts";
import { expect, test, vi } from "vitest";
import { redirectSystemPath } from "../../app/+native-intent";
import type { HostRequest } from "../api/host";
import { createBrowserSignIn } from "./browser-sign-in";
import { pendingBrowserSignIn } from "./browser-sign-in-link";
import { createSessionController } from "./session";

const first = "https://first.example";
const second = "https://second.example";
const flowId = "00000000-0000-4000-8000-000000000001";
const otherFlowId = "00000000-0000-4000-8000-000000000002";
const pending = { flowId, verifier: "v".repeat(43) };
const code = `${flowId}.${"c".repeat(43)}`;
const otherCode = `${otherFlowId}.${"d".repeat(43)}`;
const key = `obd_${"x".repeat(43)}`;
const user = { id: "c8347231-ef61-45cd-91ac-2faa896db1e3", email: "member@example.test", name: null, role: "member" };
const device = () => Response.json({
  key, name: "Test phone", userId: user.id, id: flowId, kind: "device",
  createdAt: "2026-01-01T00:00:00.000Z", expiresAt: "2026-04-01T00:00:00.000Z",
}, { status: 201, headers: { "cache-control": "no-store" } });

async function fixture(storage: { browser: string | null; session: string | null } = { browser: null, session: null }) {
  const foreground = new AbortController();
  const transport = vi.fn<HostRequest>(async (url) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/begin")) return Response.json(new URL(url).origin === first ? pending : { ...pending, flowId: otherFlowId });
    if (path.endsWith("/exchange")) return device();
    if (path.endsWith("/cancel") || path.endsWith("/current")) return new Response(null, { status: 204 });
    if (path === "/api/me") return Response.json({ user });
    throw new Error("Unexpected request");
  });
  const session = createSessionController({
    transport, development: false, read: async () => storage.session,
    write: async (value) => { storage.session = value; }, erase: async () => { storage.session = null; },
    clearData: async () => {},
  });
  const opened = vi.fn(async (_url: string) => {
    expect(JSON.parse(storage.browser ?? "null")?.pending).toBeDefined();
  });
  const browser = createBrowserSignIn({
    transport, development: false, connect: session.connect,
    read: async () => storage.browser, write: async (value) => { storage.browser = value; },
  });
  const restored = new Promise<void>((resolve) => {
    const unsubscribe = session.subscribe(() => { unsubscribe(); resolve(); });
  });
  session.setForeground(foreground.signal);
  await Promise.all([restored, browser.restore()]);
  const begin = (origin = first) => browser.begin(origin, "Test phone", foreground.signal, opened);
  return { begin, browser, session, opened, transport, foreground: foreground.signal, storage };
}

test("the fixed browser return exchanges only with the starting host and stores its ordinary device key", async () => {
  const { begin, browser, session, foreground, storage, opened, transport } = await fixture();
  await begin();
  expect(opened).toHaveBeenCalledWith(`${first}/mobile-sign-in#flow=${flowId}`);
  expect(redirectSystemPath({ path: `${MOBILE_SIGN_IN_RETURN}?code=${code}`, initial: false })).toBeNull();
  expect(pendingBrowserSignIn.current()).toBe(code);
  await browser.complete(pendingBrowserSignIn.take()!, foreground);

  const [url, init] = transport.mock.calls[1]!;
  expect(url).toBe(`${first}/api/device-sign-in/exchange`);
  expect(JSON.parse(String(init?.body))).toEqual({ code, verifier: pending.verifier });
  expect(init).toMatchObject({ credentials: "omit", redirect: "error" });
  expect(new Headers(init?.headers).has("Authorization")).toBe(false);
  expect(new Headers(transport.mock.calls[2]?.[1]?.headers).get("Authorization")).toBe(`Bearer ${key}`);
  expect(session.getState()).toMatchObject({ status: "signed-in", session: { origin: first, userId: user.id } });
  expect(JSON.parse(storage.session!)).toMatchObject({ origin: first, key });
  expect(JSON.parse(storage.browser!)).toEqual({ origin: first });
});

test("unrelated return links, a different flow, and the previous host's callback are ignored", async () => {
  const { begin, browser, session, transport, foreground } = await fixture();
  await begin();
  const wrongDestination = `https://second.example/mobile-sign-in?code=${code}`;
  expect(redirectSystemPath({ path: wrongDestination, initial: false })).toBe(wrongDestination);
  expect(pendingBrowserSignIn.take()).toBeUndefined();
  expect(redirectSystemPath({ path: `${MOBILE_SIGN_IN_RETURN}?code=${code}&host=${second}`, initial: false })).toBeNull();
  expect(pendingBrowserSignIn.take()).toBeUndefined();
  await browser.complete(otherCode, foreground);
  await begin(second);
  await browser.complete(code, foreground);
  expect(transport.mock.calls.some(([url]) => url.endsWith("/exchange"))).toBe(false);
  expect(browser.getState()).toMatchObject({ origin: second, pending: true });
  expect(session.getState().status).toBe("signed-out");
});

test("a callback after cancellation cannot sign in, including after a restart", async () => {
  const firstRun = await fixture();
  await firstRun.begin();
  firstRun.browser.cancel();
  await firstRun.browser.complete(code, firstRun.foreground);
  const restarted = await fixture(firstRun.storage);
  await restarted.browser.complete(code, restarted.foreground);
  expect(firstRun.transport.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    "/api/device-sign-in/begin", "/api/device-sign-in/cancel",
  ]);
  expect(restarted.transport).not.toHaveBeenCalled();
  expect(restarted.browser.getState()).toMatchObject({ origin: first, pending: false });
  expect(restarted.session.getState().status).toBe("signed-out");
});

test("cancelling while an exchange is in flight does not activate a late key", async () => {
  const { begin, browser, session, transport, foreground } = await fixture();
  await begin();
  const offered = Promise.withResolvers<void>();
  const late = Promise.withResolvers<Response>();
  transport.mockImplementationOnce(() => { offered.resolve(); return late.promise; });
  const completion = browser.complete(code, foreground);
  await offered.promise;
  browser.cancel();
  late.resolve(device());
  await completion;
  expect(session.getState().status).toBe("signed-out");
  expect(transport.mock.calls.some(([url]) => url.endsWith("/api/me"))).toBe(false);
  expect(transport.mock.calls.some(([url, init]) => url.endsWith("/current") && init?.method === "DELETE")).toBe(true);
});

test("a cold browser return uses a pending request restored from secure storage", async () => {
  const firstRun = await fixture();
  await firstRun.begin();
  expect(redirectSystemPath({ path: `${MOBILE_SIGN_IN_RETURN}?code=${code}`, initial: true })).toBe("/");
  const restarted = await fixture(firstRun.storage);
  await restarted.browser.complete(pendingBrowserSignIn.take()!, restarted.foreground);
  expect(restarted.opened).not.toHaveBeenCalled();
  expect(restarted.session.getState()).toMatchObject({ status: "signed-in", session: { origin: first } });
  expect(JSON.parse(restarted.storage.browser!)).toEqual({ origin: first });
});

test("browser cancellation shows an expired-or-cancelled message and the pasted-key fallback still works", async () => {
  const { begin, browser, session, transport, foreground } = await fixture();
  await begin();
  transport.mockResolvedValueOnce(Response.json({ error: "not_found" }, { status: 404 }));
  await browser.complete(code, foreground);
  expect(browser.getState()).toMatchObject({ pending: false, notice: expect.stringContaining("cancelled or expired") });
  await browser.rememberHost(first);
  await session.connect(first, key);
  expect(session.getState()).toMatchObject({ status: "signed-in", session: { origin: first } });
});

test("a host without a provider explains that the key fallback is available", async () => {
  const { begin, browser, transport, opened } = await fixture();
  transport.mockResolvedValueOnce(Response.json({ error: "not_found" }, { status: 404 }));
  await begin();
  expect(opened).not.toHaveBeenCalled();
  expect(browser.getState()).toMatchObject({ pending: false, notice: expect.stringContaining("enter it below") });
});
