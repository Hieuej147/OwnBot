import { SCREEN_TTL_MS } from "../../../packages/contracts/src/sandbox-screen.ts";
import type { CaptureCommand } from "../../../packages/contracts/src/teach-task.ts";
import { TEACH_DURATION_MS } from "../../../packages/contracts/src/teach-task.ts";
import { teachingRequest } from "./desktop.ts";

export function createScreenControl(token: string) {
  let active: {
    id: string;
    expiresAt: number;
    abort: AbortController;
    timer?: ReturnType<typeof setTimeout>;
    renewals: Set<(expiresAt: number) => void>;
    teaching?: { id: string; expiresAt: number; discard(): void };
  } | undefined;
  let operating = false;

  function clear() {
    if (!active) return;
    const previous = active;
    active = undefined;
    clearTimeout(previous.timer);
    previous.abort.abort();
    previous.teaching?.discard();
  }

  function lease(id: unknown) {
    if (active && active.expiresAt <= Date.now()) clear();
    return active?.id === id ? active : undefined;
  }

  return {
    lease,
    inUse: () => Boolean(active && active.expiresAt > Date.now()),
    busy: () => operating,
    change(body: unknown) {
      const { action, id, expiresAt } = (body ?? {}) as Record<string, unknown>;
      if (action === "release") {
        clear();
        return true;
      }
      if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id) ||
          typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) ||
          expiresAt <= Date.now() || expiresAt > Date.now() + SCREEN_TTL_MS) return false;
      if (action === "acquire") {
        if (active && !lease(active.id)) clear();
        if (operating || active?.teaching) return false;
        clear();
        active = { id, expiresAt, abort: new AbortController(), renewals: new Set() };
      } else if (action !== "renew" || !lease(id)) return false;
      const current = active!;
      if (expiresAt > current.expiresAt) {
        current.expiresAt = expiresAt;
        for (const renew of current.renewals) renew(expiresAt);
      }
      clearTimeout(current.timer);
      current.timer = setTimeout(clear, Math.max(1, current.expiresAt - Date.now()));
      current.timer.unref();
      return true;
    },
    beginOperation() {
      if (operating || (active && lease(active.id))) return;
      operating = true;
      return () => { operating = false; };
    },
    async capture(id: unknown, command: CaptureCommand) {
      const current = lease(id);
      if (!current) return { status: "not_found" };
      const { teaching } = current;
      if (command.action === "start") {
        if (teaching && teaching.expiresAt <= Date.now()) {
          const result = await teachingRequest(token, { id: teaching.id, action: "discard" }).catch(() => ({ status: "unavailable" }));
          if (current.teaching === teaching && result.status !== "unavailable") delete current.teaching;
          if (lease(id) !== current) return { status: "not_found" };
        }
        if (current.teaching) return { status: "busy" };
        current.teaching = {
          id: command.id, expiresAt: Date.now() + TEACH_DURATION_MS,
          discard: () => { void teachingRequest(token, { id: command.id, action: "discard" }).catch(() => {}); },
        };
        const result = await teachingRequest(token, command).catch(() => ({ status: "unavailable" }));
        if (result.status !== "ok" || !lease(id)) {
          current.teaching.discard();
          delete current.teaching;
        }
        return lease(id) ? result : { status: "not_found" };
      }
      if (teaching?.id !== command.id) return { status: "not_found" };
      const result = await teachingRequest(token, command).catch(() => ({ status: "unavailable" }));
      if (command.action === "discard" && result.status !== "unavailable") delete current.teaching;
      return lease(id) ? result : { status: "not_found" };
    },
  };
}
