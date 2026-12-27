import { afterEach, expect, it, vi } from "vitest";
import { createScreenControl } from "./screen-control.ts";
import { teachingRequest } from "./desktop.ts";

vi.mock("./desktop.ts", () => ({ teachingRequest: vi.fn(async () => ({ status: "ok" })) }));
afterEach(() => vi.useRealTimers());

it("pins input and recording to one active lease, discards on expiry, and serializes desktop operations", async () => {
  vi.useFakeTimers();
  const control = createScreenControl("fixture");
  const id = crypto.randomUUID();
  const other = crypto.randomUUID();
  const recording = crypto.randomUUID();
  const expiresAt = Date.now() + 1_000;
  const finish = control.beginOperation();
  expect(control.change({ action: "acquire", id, expiresAt })).toBe(false);
  finish?.();
  expect(control.change({ action: "acquire", id, expiresAt })).toBe(true);
  const lease = control.lease(id)!;
  expect(control.lease(other)).toBeUndefined();
  expect(control.beginOperation()).toBeUndefined();
  await expect(control.capture(other, { id: recording, action: "start" })).resolves.toEqual({ status: "not_found" });
  await expect(control.capture(id, { id: recording, action: "start" })).resolves.toEqual({ status: "ok" });
  expect(control.change({ action: "renew", id: other, expiresAt: expiresAt + 1_000 })).toBe(false);
  expect(control.change({ action: "renew", id, expiresAt: expiresAt + 1_000 })).toBe(true);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(control.lease(id)).toBe(lease);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(lease.abort.signal.aborted).toBe(true);
  expect(teachingRequest).toHaveBeenCalledWith("fixture", { id: recording, action: "discard" });
  expect(control.lease(id)).toBeUndefined();
});
