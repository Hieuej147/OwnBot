import { expect, it, vi } from "vitest";
import { createRunErrorStore } from "./run-errors";

it("ignores a stopped run but still reports a provider failure", () => {
  const store = createRunErrorStore();
  const changed = vi.fn();
  store.subscribe(changed);
  store.report("thread", Object.assign(new Error("Run cancelled"), { code: "cancelled" }));
  expect(store.get("thread")).toBeUndefined();
  expect(changed).not.toHaveBeenCalled();
  store.report("thread", Object.assign(new Error("Provider failed"), { code: "provider" }), "failed");
  expect(store.get("thread")?.title).toBe("Something went wrong");
});
