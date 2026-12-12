/** Pulls audio in order and keeps at most the current and next synthesis request in flight. */
export function createPlayback(options: {
  render(text: string, signal: AbortSignal): Promise<ArrayBuffer>;
  play(bytes: ArrayBuffer, signal: AbortSignal, started: () => void): Promise<void>;
  onStart(text: string): void;
  onIdle(): void;
  onError(error: unknown): void;
}) {
  const cancel = new AbortController();
  const queue: { text: string; clip?: Promise<{ bytes: ArrayBuffer } | { error: unknown }> }[] = [];
  let playing = false;
  let started = false;
  function prefetch() {
    for (const item of queue.slice(0, 2)) {
      item.clip ??= options.render(item.text, cancel.signal).then((bytes) => ({ bytes }), (error: unknown) => ({ error }));
    }
  }
  async function drain() {
    playing = true;
    try {
      while (!cancel.signal.aborted && queue.length > 0) {
        prefetch();
        const item = queue[0]!;
        const clip = await item.clip!;
        if (cancel.signal.aborted) return;
        if ("error" in clip) throw clip.error;
        await options.play(clip.bytes, cancel.signal, () => { started = true; options.onStart(item.text); });
        if (cancel.signal.aborted) return;
        queue.shift();
        started = false;
      }
    } catch (error) {
      if (!cancel.signal.aborted) {
        cancel.abort();
        queue.length = 0;
        options.onError(error);
      }
    } finally {
      playing = false;
    }
    if (!cancel.signal.aborted) options.onIdle();
  }
  return {
    get busy() { return playing && !cancel.signal.aborted; },
    push(texts: readonly string[]) {
      if (cancel.signal.aborted || texts.length === 0) return;
      for (const text of texts) queue.push({ text });
      prefetch();
      if (!playing) void drain();
    },
    /** Stops playback and returns the texts that had not started. */
    stop(): string[] {
      cancel.abort();
      return queue.splice(0).slice(started ? 1 : 0).map(({ text }) => text);
    },
  };
}
