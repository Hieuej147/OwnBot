/** An unbounded single-reader queue of provider events: producers push, one turn drains it. */
export function eventQueue<T>() {
  const items: T[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  let failure: { error: unknown } | undefined;
  const notify = () => { wake?.(); wake = undefined; };
  return {
    push(item: T) { if (!closed) { items.push(item); notify(); } },
    close() { closed = true; notify(); },
    fail(error: unknown) { failure ??= { error }; closed = true; notify(); },
    async *drain(): AsyncGenerator<T> {
      for (;;) {
        const next = items.shift();
        if (next !== undefined) { yield next; continue; }
        if (failure) throw failure.error;
        if (closed) return;
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    },
  };
}

/** Pending answers to the provider's permission requests, by request id. */
export function permissionAnswers<T = boolean>(refused: T) {
  const pending = new Map<string, (answer: T) => void>();
  return {
    wait(requestId: string, signal: AbortSignal): Promise<T> {
      return new Promise((resolve) => {
        if (signal.aborted) { resolve(refused); return; }
        const done = (answer: T) => { pending.delete(requestId); signal.removeEventListener("abort", abort); resolve(answer); };
        const abort = () => done(refused);
        pending.set(requestId, done);
        signal.addEventListener("abort", abort, { once: true });
      });
    },
    answer(requestId: string, answer: T): void {
      const done = pending.get(requestId);
      if (!done) throw new Error("unknown permission request");
      done(answer);
    },
    denyAll(): void { for (const done of [...pending.values()]) done(refused); },
  };
}
