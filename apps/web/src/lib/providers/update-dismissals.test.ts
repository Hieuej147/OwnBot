import { afterEach, expect, test, vi } from "vitest";
import { dismissProviderUpdate, isProviderUpdateDismissed } from "./update-dismissals";

afterEach(() => vi.unstubAllGlobals());

test("remembers each dismissed version for only the matching viewer and provider", () => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });

  expect(isProviderUpdateDismissed("viewer-a", "codex", "1.1.0")).toBe(false);
  dismissProviderUpdate("viewer-a", "codex", "1.1.0");
  expect(isProviderUpdateDismissed("viewer-a", "codex", "1.1.0")).toBe(true);
  expect(isProviderUpdateDismissed("viewer-a", "claude", "1.1.0")).toBe(false);
  expect(isProviderUpdateDismissed("viewer-b", "codex", "1.1.0")).toBe(false);
  expect(isProviderUpdateDismissed("viewer-a", "codex", "1.2.0")).toBe(false);

  dismissProviderUpdate("viewer-a", "codex", "1.2.0");
  expect(isProviderUpdateDismissed("viewer-a", "codex", "1.2.0")).toBe(true);
  expect(isProviderUpdateDismissed("viewer-a", "codex", "1.1.0")).toBe(true);
});

test("handles unavailable browser storage for both reading and dismissing", () => {
  const blocked = () => { throw new Error("Storage is blocked"); };
  vi.stubGlobal("localStorage", { getItem: blocked, setItem: blocked });

  expect(isProviderUpdateDismissed("viewer-a", "codex", "1.1.0")).toBe(false);
  expect(() => dismissProviderUpdate("viewer-a", "codex", "1.1.0")).not.toThrow();
});
