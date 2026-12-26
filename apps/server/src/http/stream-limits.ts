import type { BaseEvent } from "@ag-ui/core";
import { sseHeaders, sseResponse } from "@ownbot/runner/agui/encoder.ts";
import type { Context } from "hono";
import { logEvent } from "../logging/context.ts";
import type { LimitStore } from "../services/limit-store.ts";
import { RequestError } from "./errors.ts";

const TTL_MS = 75_000;
const RENEW_MS = 20_000;

type StreamLease = { expired: AbortSignal; release(): Promise<void> };

export function createStreamLimit(store: LimitStore, pool: "run" | "change_feed", max: number) {
  return async (userId: string): Promise<StreamLease> => {
    const reservedAt = performance.now();
    const reserved = await store.reserve(userId, pool, max, TTL_MS);
    if (!reserved) throw new RequestError("rate_limit");
    const id = reserved;
    const lost = new AbortController();
    let released: Promise<void> | undefined;
    let expiry: ReturnType<typeof setTimeout>;
    let renewal: ReturnType<typeof setTimeout>;
    const report = (error: unknown) => logEvent({ event: "http.internal_error", error });
    const release = () => {
      clearTimeout(expiry);
      clearTimeout(renewal);
      return released ??= store.release(id).catch(report);
    };
    function expire() {
      lost.abort();
      void release();
    }
    function schedule(start: number) {
      // Use the start of the database call as a conservative bound on the lease lifetime.
      const remaining = TTL_MS - (performance.now() - start);
      if (remaining <= 0) return expire();
      expiry = setTimeout(expire, remaining);
      renewal = setTimeout(() => {
        const renewingAt = performance.now();
        void store.renew(id, TTL_MS).then((renewed) => {
          if (released) return;
          if (!renewed) return expire();
          clearTimeout(expiry);
          schedule(renewingAt);
        }).catch((error) => { report(error); expire(); });
      }, Math.max(0, RENEW_MS - (performance.now() - start)));
      expiry.unref();
      renewal.unref();
    }
    schedule(reservedAt);
    return { expired: lost.signal, release };
  };
}

/** Await release when a reader cancels or observes EOF. */
export function bindStreamLease(response: Response, lease: StreamLease) {
  const reader = response.body!.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (!next.done) return controller.enqueue(next.value);
        await lease.release();
        controller.close();
      } catch (error) {
        await lease.release();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try { await reader.cancel(reason); }
      finally { await lease.release(); }
    },
  }, { highWaterMark: 0 });
  return new Response(body, response);
}

export type RunStream = (c: Context, open: (reserve: () => Promise<boolean>) => Promise<AsyncIterable<BaseEvent> | null>) => Promise<Response>;

export function createRunStream(store: LimitStore): RunStream {
  // Submissions and reconnects use one pool, with room for parallel threads and reconnect overlap.
  const acquire = createStreamLimit(store, "run", 8);
  return async (c, open) => {
    const signal = c.req.raw.signal;
    let lease: StreamLease | undefined;
    const releaseSlot = () => { void lease?.release(); };
    // Admission can still be in progress when the client goes away.
    signal.addEventListener("abort", releaseSlot, { once: true });
    try {
      const events = await open(async () => {
        // Hono dispatches HEAD through GET and discards the response body.
        if (c.req.method === "HEAD") return false;
        lease = await acquire(c.get("actorId"));
        if (signal.aborted) await lease.release();
        return true;
      });
      if (events && lease) {
        const lifetime = AbortSignal.any([signal, lease.expired]);
        return bindStreamLease(sseResponse(events, releaseSlot, lifetime), lease);
      }
      await lease?.release();
      return new Response(null, { headers: sseHeaders() });
    } catch (error) {
      await lease?.release();
      throw error;
    } finally {
      signal.removeEventListener("abort", releaseSlot);
    }
  };
}
