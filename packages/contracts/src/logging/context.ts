import { AsyncLocalStorage } from "node:async_hooks";
import type { LogBindings } from "./types.ts";

const storage = new AsyncLocalStorage<LogBindings>();

export function logContext(): LogBindings {
  return storage.getStore() ?? {};
}

export function runWithLogContext<T>(bindings: LogBindings, fn: () => T): T {
  return storage.run({ ...storage.getStore(), ...bindings }, fn);
}
