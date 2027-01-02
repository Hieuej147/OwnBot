/// <reference lib="es2024.promise" />

import { expect, test, vi } from "vitest";
import type { HostRequest } from "../api/host";
import { createSessionController } from "./session";

const first = "https://first.example";
const second = "https://second.example";
const key = `obd_${"x".repeat(43)}`;
const user = { id: "00000000-0000-4000-8000-000000000001", email: "member@example.test", name: null, role: "member" };
const me = () => Response.json({ user });

function fixture(transport: HostRequest, initial: string | null = null) {
  let value = initial;
  const erased = Promise.withResolvers<void>();
  const clearData = vi.fn(async () => {});
  const write = vi.fn(async (next: string) => { value = next; });
  const controller = createSessionController({ development: false, transport, read: async () => value, write,
    erase: async () => { value = null; erased.resolve(); }, clearData });
  const foreground = new AbortController();
  controller.setForeground(foreground.signal);
  const session = () => {
    const state = controller.getState();
    if (state.status !== "signed-in") throw new Error("Expected a signed-in session.");
    return state.session;
  };
  function until(status: ReturnType<typeof controller.getState>["status"]) {
    if (controller.getState().status === status) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const unsubscribe = controller.subscribe(() => {
        if (controller.getState().status === status) { unsubscribe(); resolve(); }
      });
    });
  }
  return { controller, session, until, erased: erased.promise, write, clearData, foreground, stored: () => value !== null };
}

test("verifies the identity before storing the key and ignores a late sign-in on another host", async () => {
  const oldRequest = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<AbortSignal>();
  const transport = vi.fn<HostRequest>((url, init) => {
    if (url === `${first}/api/me`) { started.resolve(init!.signal!); return oldRequest.promise; }
    return Promise.resolve(me());
  });
  const { controller, write, session, until } = fixture(transport);
  await until("signed-out");
  const old = controller.connect(first, key);
  const outcome = expect(old).rejects.toMatchObject({ name: "AbortError" });
  const signal = await started.promise;
  expect(write).not.toHaveBeenCalled();
  await controller.connect(second, key);
  expect(signal.aborted).toBe(true);
  oldRequest.resolve(me());
  await outcome;
  expect(write).toHaveBeenCalledOnce();
  expect(session()).toMatchObject({ origin: second, userId: user.id });
});

test("sign-out aborts requests, clears local data and attempts to revoke a key while offline", async () => {
  const late = Promise.withResolvers<Response>();
  const transport = vi.fn<HostRequest>((url, init) => {
    if (url.endsWith("/api/me")) return Promise.resolve(me());
    if (init?.method === "DELETE") return Promise.reject(new Error("Offline"));
    return late.promise;
  });
  const { controller, session, until, erased, stored, clearData } = fixture(transport);
  await until("signed-out");
  await controller.connect(first, key);
  clearData.mockClear();
  const request = session().request("/api/threads");
  const outcome = expect(request).rejects.toMatchObject({ name: "AbortError" });
  const requestSignal = transport.mock.calls.at(-1)?.[1]?.signal;
  session().signOut();
  expect(controller.getState().status).toBe("signed-out");
  expect(requestSignal?.aborted).toBe(true);
  expect(transport.mock.calls.at(-1)?.[0]).toBe(`${first}/api/me/devices/current`);
  expect(transport.mock.calls.at(-1)?.[1]?.method).toBe("DELETE");
  await erased;
  expect(stored()).toBe(false);
  expect(clearData).toHaveBeenCalledOnce();
  late.resolve(Response.json({}));
  await outcome;
});

test("a 401 from the old host cannot sign out the new host or expose its response", async () => {
  const late = Promise.withResolvers<Response>();
  const transport: HostRequest = async (url, init) => {
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    return url.endsWith("/api/me") ? me() : late.promise;
  };
  const { controller, session, until, stored } = fixture(transport);
  await until("signed-out");
  await controller.connect(first, key);
  const oldSession = session();
  const old = oldSession.request("/api/threads");
  const result = expect(old).rejects.toMatchObject({ name: "AbortError" });
  await controller.connect(second, key);
  late.resolve(new Response(null, { status: 401 }));
  await result;
  oldSession.signOut();
  expect(session().origin).toBe(second);
  expect(stored()).toBe(true);
});

test("restores the saved identity before verification and keeps it on a network failure", async () => {
  const verify = Promise.withResolvers<Response>();
  const transport = vi.fn<HostRequest>(() => verify.promise);
  const { controller, session, until, stored, clearData } = fixture(transport, JSON.stringify({ origin: first, key, me: { user } }));
  await until("signed-in");
  expect(session().userId).toBe(user.id);
  expect(transport.mock.calls[0]?.[0]).toBe(`${first}/api/me`);
  verify.reject(new Error("Offline"));
  await verify.promise.catch(() => undefined);
  expect(controller.getState().status).toBe("signed-in");
  expect(stored()).toBe(true);
  expect(clearData).not.toHaveBeenCalled();
});

test("ends startup with the existing sign-in notice if the saved session cannot be read", async () => {
  const read = Promise.withResolvers<string | null>();
  const transport = vi.fn<HostRequest>();
  const controller = createSessionController({
    development: false, transport, read: () => read.promise, write: vi.fn(), erase: vi.fn(), clearData: vi.fn(),
  });
  const changed = Promise.withResolvers<void>();
  const unsubscribe = controller.subscribe(() => changed.resolve());
  controller.setForeground(new AbortController().signal);
  expect(controller.getState().status).toBe("loading");
  read.reject(new Error("Secure storage is unavailable"));
  await changed.promise;
  unsubscribe();
  expect(controller.getState()).toEqual({
    status: "signed-out", notice: "Could not open the saved sign-in. Unlock your device and try again.",
  });
  expect(transport).not.toHaveBeenCalled();
});

test("a 401 on restore forgets the key and the saved chats with a sign-in notice", async () => {
  const verify = Promise.withResolvers<Response>();
  const transport = vi.fn<HostRequest>(() => verify.promise);
  const { controller, until, erased, stored, clearData } = fixture(transport, JSON.stringify({ origin: first, key, me: { user } }));
  await until("signed-in");
  verify.resolve(new Response(null, { status: 401 }));
  await until("signed-out");
  expect(controller.getState()).toMatchObject({ notice: expect.stringContaining("no longer works") });
  await erased;
  expect(stored()).toBe(false);
  expect(clearData).toHaveBeenCalledOnce();
  expect(transport).toHaveBeenCalledOnce();
});

test("rejects an invalid identity and never stores the unverified key", async () => {
  const { controller, until, write } = fixture(async () => Response.json({ user: { ...user, id: "invalid" } }));
  await until("signed-out");
  await expect(controller.connect(first, key)).rejects.toThrow("Could not verify the key");
  expect(write).not.toHaveBeenCalled();
});

test("coming back to the app keeps an unchanged identity and checks it again only after a while", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    let current = user;
    const transport = vi.fn<HostRequest>(async () => Response.json({ user: current }));
    const { controller, until, foreground } = fixture(transport, JSON.stringify({ origin: first, key, me: { user } }));
    await until("signed-in");
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
    const published = vi.fn();
    controller.subscribe(published);
    const signedIn = controller.getState();
    foreground.abort();
    controller.setForeground(undefined);
    const back = new AbortController();
    controller.setForeground(back.signal);
    await Promise.resolve();
    // One update hands the new foreground signal to the session; the identity is not checked again yet.
    expect(published).toHaveBeenCalledTimes(2);
    expect(transport).toHaveBeenCalledTimes(1);
    const state = controller.getState();
    expect(state.status === "signed-in" && signedIn.status === "signed-in" && state.me).toBe(signedIn.status === "signed-in" && signedIn.me);

    vi.setSystemTime(Date.now() + 10 * 60_000);
    current = { ...user, role: "admin" };
    back.abort();
    controller.setForeground(undefined);
    const later = new AbortController();
    controller.setForeground(later.signal);
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => { const next = controller.getState(); expect(next.status === "signed-in" && next.me.user.role).toBe("admin"); });
  } finally { vi.useRealTimers(); }
});
