import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { LimitStore } from "../services/limit-store.ts";
import { bindStreamLease, createStreamLimit } from "../http/stream-limits.ts";
import { logEvent } from "../logging/context.ts";
import { trackSseConnection } from "@ownbot/runner/logging/sse-metrics.ts";
import type { createChangeFeed } from "../services/change-feed.ts";

const PING_MS = 15_000;
const MAX_PENDING_CHANGES = 128;

export function eventRoutes(feed: ReturnType<typeof createChangeFeed>, store: LimitStore): Hono {
  const app = new Hono();
  // The change feed is app-wide. Allow a few active tabs or devices per actor.
  const acquire = createStreamLimit(store, "change_feed", 4);
  app.get("/", async (c) => {
    c.header("X-Accel-Buffering", "no");
    if (c.req.method === "HEAD") return c.body(null, 200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const userId = c.get("actorId");
    const checkCredential = c.get("checkCredential");
    const lease = await acquire(userId);
    const signal = AbortSignal.any([c.req.raw.signal, lease.expired]);
    const release = () => { void lease.release(); };
    signal.addEventListener("abort", release, { once: true });
    try {
      if (!signal.aborted) await feed.start();
    }
    catch (error) { await lease.release(); throw error; }
    finally { signal.removeEventListener("abort", release); }
    const response = streamSSE(c, async (stream) => {
      if (signal.aborted) { await lease.release(); return; }
      const close = trackSseConnection();
      const pending = new Set<string>();
      let ready = true;
      let ping = false;
      let wake: (() => void) | undefined;
      let checking: Promise<boolean> | undefined;
      const authorize = () => checking ??= (async () => {
        try {
          if (await checkCredential()) return !stream.aborted;
        } catch (error) {
          logEvent({ event: "http.internal_error", error });
        }
        stream.abort();
        return false;
      })().finally(() => { checking = undefined; });
      const abort = () => stream.abort();
      const unsubscribe = feed.subscribe(userId, (change) => {
        if (change) pending.add(JSON.stringify(change));
        if (!change || pending.size > MAX_PENDING_CHANGES) {
          pending.clear();
          ready = true;
        }
        wake?.();
      });
      const timer = setInterval(() => {
        ping = true;
        if (wake) wake();
        else void authorize(); // Also check credentials when a slow reader blocks a write.
      }, PING_MS);
      function cleanup() {
        clearInterval(timer);
        unsubscribe();
        signal.removeEventListener("abort", abort);
        close();
        void lease.release();
      }
      stream.onAbort(() => { cleanup(); wake?.(); });
      signal.addEventListener("abort", abort, { once: true });
      try {
        while (!stream.aborted) {
          if (!ready && !pending.size && !ping) {
            await new Promise<void>((resolve) => { wake = resolve; });
            wake = undefined;
            continue;
          }
          if (!await authorize()) break;
          ping = false;
          if (ready) {
            ready = false;
            await stream.writeSSE({ event: "ready", data: "" });
          } else if (pending.size > 0) {
            const data = pending.values().next().value!;
            pending.delete(data);
            await stream.writeSSE({ event: "changed", data });
          } else {
            await stream.writeSSE({ event: "ping", data: "" });
          }
        }
      } catch (error) {
        logEvent({ event: "http.internal_error", error });
      } finally {
        if (!stream.aborted) cleanup();
      }
    });
    return bindStreamLease(response, lease);
  });
  return app;
}
