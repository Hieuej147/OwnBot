import {
  HostDeviceCreatedSchema, MOBILE_SIGN_IN_PAGE, MobileSignInPendingSchema, MobileSignInReturnSchema, MobileSignInStartSchema,
} from "@ownbot/contracts";
import { z } from "zod";
import { createHostRequest, hostOrigin, type HostRequest } from "../api/host";
import { HostResponseError, hostJson, jsonInit } from "../api/json";

const storedSchema = z.object({ origin: z.string(), pending: MobileSignInPendingSchema.optional() }).strict();
type Stored = z.infer<typeof storedSchema>;
type BrowserSignInState = { origin?: string; pending: boolean; busy: boolean; notice?: string };

interface Dependencies {
  transport: HostRequest;
  development: boolean;
  read: () => Promise<string | null>;
  write: (value: string) => Promise<void>;
  connect: (origin: string, key: string, signal: AbortSignal) => Promise<void>;
}

const unavailable = "Browser sign-in is unavailable on this host. If you have a device key, enter it below.";
const expired = "This sign-in was cancelled or expired. Start again to sign in.";
const saveFailed = "Could not update the saved sign-in. Unlock your device and try again.";

export function createBrowserSignIn(deps: Dependencies) {
  let saved: Stored | undefined;
  let state: BrowserSignInState = { pending: false, busy: false };
  let opening: Promise<void> | undefined;
  let persistence = Promise.resolve();
  let attempt = new AbortController();
  const listeners = new Set<() => void>();

  function publish(busy = false, notice?: string) {
    state = { origin: saved?.origin, pending: Boolean(saved?.pending), busy, notice };
    listeners.forEach((listener) => listener());
  }

  function restore() {
    return opening ??= (async () => {
      try {
        const value = await deps.read();
        if (value) {
          const stored = storedSchema.parse(JSON.parse(value));
          saved = { ...stored, origin: hostOrigin(stored.origin, deps.development) };
        }
        publish();
      } catch {
        publish(false, "Could not open the saved host. Unlock your device and try again.");
      }
    })();
  }

  function save(next: Stored) {
    saved = next;
    const written = persistence.then(() => deps.write(JSON.stringify(next)));
    persistence = written.catch(() => undefined);
    return written;
  }

  // These requests are best-effort. Secure storage and the attempt signal control local acceptance.
  function release(origin: string, path: string, init: RequestInit, key?: string) {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), 3_000);
    void createHostRequest(origin, key, deps.transport)(path, { ...init, signal: timeout.signal })
      .then(async (response) => { await response.body?.cancel(); })
      .catch(() => undefined)
      .finally(() => clearTimeout(timer));
  }

  function replace(origin: string) {
    const previous = saved;
    attempt.abort();
    attempt = new AbortController();
    if (previous?.pending) release(previous.origin, "/api/device-sign-in/cancel", jsonInit("POST", previous.pending));
    return save({ origin });
  }

  async function rememberHost(address: string) {
    const origin = hostOrigin(address, deps.development);
    await restore();
    const written = replace(origin);
    publish();
    await written.catch(() => { throw new Error(saveFailed); });
  }

  function cancel() {
    if (!saved) return;
    const written = replace(saved.origin);
    const generation = attempt.signal;
    publish();
    void written.catch(() => { if (!generation.aborted) publish(false, saveFailed); });
  }

  async function begin(address: string, name: string, foreground: AbortSignal, openBrowser: (url: string) => Promise<unknown>) {
    const origin = hostOrigin(address, deps.development);
    await restore();
    if (foreground.aborted || state.busy) return;
    const remembered = replace(origin);
    const generation = attempt.signal;
    const signal = AbortSignal.any([generation, foreground]);
    publish(true);
    let openingBrowser = false;
    try {
      await remembered;
      if (signal.aborted) return;
      const body = MobileSignInStartSchema.parse({ name });
      const pending = await hostJson(createHostRequest(origin, undefined, deps.transport), "/api/device-sign-in/begin",
        MobileSignInPendingSchema, jsonInit("POST", body, signal));
      if (signal.aborted) return;
      await save({ origin, pending });
      if (signal.aborted) return;
      openingBrowser = true;
      publish();
      await openBrowser(`${origin}${MOBILE_SIGN_IN_PAGE}#flow=${pending.flowId}`);
    } catch (failure) {
      if (generation.aborted) return;
      if (saved?.pending) cancel();
      publish(false, failure instanceof HostResponseError && failure.status === 404
        ? unavailable : "Could not open browser sign-in. Check your connection and try again.");
    } finally {
      if (!generation.aborted && !openingBrowser && state.busy) publish();
    }
  }

  async function complete(input: string, foreground: AbortSignal) {
    await restore();
    const code = MobileSignInReturnSchema.shape.code.safeParse(input).data;
    const current = saved;
    if (!code || !current?.pending || !code.startsWith(`${current.pending.flowId}.`) || foreground.aborted || state.busy) return;
    const { origin, pending } = current;
    const generation = attempt.signal;
    const signal = AbortSignal.any([generation, foreground]);
    publish(true);
    let key: string | undefined;
    let notice: string | undefined;
    try {
      const device = await hostJson(createHostRequest(origin, undefined, deps.transport), "/api/device-sign-in/exchange",
        HostDeviceCreatedSchema, jsonInit("POST", { code, verifier: pending.verifier }, signal));
      key = device.key;
      if (signal.aborted) throw signal.reason;
      await deps.connect(origin, key, signal);
    } catch (failure) {
      if (key) release(origin, "/api/me/devices/current", { method: "DELETE" }, key);
      notice = failure instanceof HostResponseError && failure.status === 404
        ? expired : "Could not finish browser sign-in. Start again to sign in.";
    } finally {
      if (!generation.aborted) {
        await save({ origin }).catch(() => { notice = saveFailed; });
        if (!generation.aborted) publish(false, notice);
      }
    }
  }

  return {
    getState: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    restore, rememberHost, cancel, begin, complete,
  };
}
