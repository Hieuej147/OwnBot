import type { BaseEvent } from "@ag-ui/core";
import { sseHeaders, sseResponse } from "@ownbot/runner/agui/encoder.ts";
import type { Context } from "hono";
import { RequestError } from "./errors.ts";

export function createStreamLimit(max: number) {
  const active = new Map<string, number>();
  return (userId: string) => {
    const count = active.get(userId) ?? 0;
    if (count >= max) throw new RequestError("rate_limit");
    active.set(userId, count + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = active.get(userId)! - 1;
      if (remaining === 0) active.delete(userId);
      else active.set(userId, remaining);
    };
  };
}

export type RunStream = (c: Context, open: (reserve: () => boolean) => Promise<AsyncIterable<BaseEvent> | null>) => Promise<Response>;

export function createRunStream(): RunStream {
  // Submissions and reconnects use one pool, with room for parallel threads and reconnect overlap.
  const acquire = createStreamLimit(8);
  return async (c, open) => {
    const signal = c.req.raw.signal;
    let release: (() => void) | undefined;
    const releaseSlot = () => release?.();
    // Admission can still be in progress when the client goes away.
    signal.addEventListener("abort", releaseSlot, { once: true });
    try {
      const events = await open(() => {
        // Hono dispatches HEAD through GET and discards the response body.
        if (c.req.method === "HEAD") return false;
        release = acquire(c.get("actorId"));
        if (signal.aborted) releaseSlot();
        return true;
      });
      if (events) return sseResponse(events, releaseSlot, signal);
      releaseSlot();
      return new Response(null, { headers: sseHeaders() });
    } catch (error) {
      releaseSlot();
      throw error;
    } finally {
      signal.removeEventListener("abort", releaseSlot);
    }
  };
}
