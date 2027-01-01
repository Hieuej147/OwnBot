import { ChangeEventSchema, type ChangeEvent, type ThreadRecord } from "@ownbot/contracts";
import { fallbackInterval } from "@ownbot/client-core";
import type { ChatHistorySnapshot } from "../chat/chat-history";
import type { HostRequest } from "./host";
import { readSse } from "./sse";

/** `connected` on the safety tick: whether the change feed is up, so hints since its ready are not lost. */
export type Change = ChangeEvent | { topic: "ready" | "chat-sync-fallback" } | { topic: "safety"; connected: boolean }
  | { topic: "chat-catchup"; thread: ThreadRecord; snapshot?: ChatHistorySnapshot };
type Listener = (change: Change) => void;

export function createChangeFeed(random = Math.random) {
  const listeners = new Set<Listener>();
  let scope: AbortController | undefined;
  const announce = (change: Change) => listeners.forEach((listener) => listener(change));
  let closing = Promise.resolve();

  function start(request: HostRequest, foreground: AbortSignal) {
    scope?.abort();
    const current = new AbortController();
    scope = current;
    const signal = AbortSignal.any([foreground, current.signal]);
    if (signal.aborted) return;
    let failures = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let connected = false;

    function publish(change: Change) {
      if (!signal.aborted) announce(change);
    }

    async function listen() {
      if (signal.aborted) return;
      const connectedAt = Date.now();
      try {
        const response = await request("/api/events", { headers: { Accept: "text/event-stream" }, signal });
        for await (const frame of readSse(response, signal)) {
          if (frame.event === "ready") {
            connected = true;
            publish({ topic: "ready" });
          }
          if (frame.event !== "changed") continue;
          let body: unknown;
          try { body = JSON.parse(frame.data); } catch { continue; }
          const parsed = ChangeEventSchema.safeParse(body);
          if (parsed.success) publish(parsed.data);
        }
      } catch { /* A change hint may be lost. Ready refreshes the displayed data. */ }
      connected = false;
      if (signal.aborted) return;
      if (Date.now() - connectedAt >= 30_000) failures = 0;
      const backoff = 1_000 * 2 ** Math.min(failures++, 5);
      retry = setTimeout(connect, Math.min(30_000, backoff * (0.75 + random() * 0.5)));
    }

    function connect() { closing = closing.then(listen); }

    const safety = setInterval(() => publish({ topic: "safety", connected }), fallbackInterval(false, random()));
    signal.addEventListener("abort", () => { clearInterval(safety); clearTimeout(retry); }, { once: true });
    connect();
    return () => current.abort();
  }

  return {
    start,
    /** Tells open screens about a change this app just made. */
    publish: announce,
    subscribe(listener: Listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

export type ChangeFeed = ReturnType<typeof createChangeFeed>;
