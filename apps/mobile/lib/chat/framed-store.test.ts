import { expect, test, vi } from "vitest";
import { createFramedStore } from "./framed-store";

test("publishes the latest text once per frame and preserves older rows", () => {
  const old = { text: "Earlier reply" };
  let messages = [old, { text: "New" }];
  let changed!: () => void;
  let frame!: () => void;
  const cancel = vi.fn();
  const schedule = vi.fn((flush: () => void) => { frame = flush; return cancel; });
  const stop = vi.fn();
  const store = createFramedStore(() => messages, (listen) => { changed = listen; return stop; }, schedule);
  const notify = vi.fn();
  const unsubscribe = store.subscribe(notify);
  const initial = store.getSnapshot();
  messages = [old, { text: "New **" }];
  changed();
  messages = [old, { text: "New **reply" }];
  changed();
  expect(schedule).toHaveBeenCalledOnce();
  expect(store.getSnapshot()).toBe(initial);
  expect(notify).not.toHaveBeenCalled();
  frame();
  expect(notify).toHaveBeenCalledOnce();
  expect(store.getSnapshot()).toBe(messages);
  expect(store.getSnapshot()[0]).toBe(old);

  messages = [old, { text: "New **reply**" }];
  changed();
  unsubscribe();
  expect(stop).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledOnce();
});
