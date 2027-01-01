import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { LimitStore } from "../services/limit-store.ts";
import { bindStreamLease, createStreamLimit } from "../http/stream-limits.ts";
import { logEvent } from "../logging/context.ts";
import { trackSseConnection } from "@ownbot/runner/metrics/sse-metrics.ts";
import type { createChangeFeed } from "../services/change-feed.ts";

const PING_MS = 15_000;
/** A ping carries nothing, so idle streams recheck the credential on every fourth one (once a minute). */
const PING_CHECK_EVERY = 4;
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
      let pings = 0;
      let pingCheckDue = false;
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
      }, () => {
        // A revocation names the person, not the credential: each stream rechecks its own, so only a revoked
        // one closes. One still valid resyncs, since the person's role or sessions changed. Queued changes
        // stay: the same transaction often publishes them right after the revocation, so clearing them would
        // make their delivery depend on timing.
        void authorize().then((valid) => {
          if (!valid) return;
          ready = true;
          wake?.();
        });
      });
      const timer = setInterval(() => {
        ping = true;
        if (++pings % PING_CHECK_EVERY === 0) pingCheckDue = true;
        if (wake) wake();
        else if (pingCheckDue) {
          // Also check credentials when a slow reader blocks a write.
          pingCheckDue = false;
          void authorize();
        }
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
          ping = false;
          if (ready || pending.size > 0) {
            // Every change queued before this check is covered by it; later ones wait for the next check.
            if (!await authorize()) break;
            const frames = [...(ready ? [{ event: "ready", data: "" }] : []), ...[...pending].map((data) => ({ event: "changed", data }))];
            ready = false;
            pending.clear();
            for (const frame of frames) await stream.writeSSE(frame);
          } else {
            if (pingCheckDue) {
              pingCheckDue = false;
              if (!await authorize()) break;
            }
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
