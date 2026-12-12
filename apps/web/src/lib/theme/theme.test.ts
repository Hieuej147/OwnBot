import { afterEach, describe, expect, test, vi } from "vitest";
import {
  THEME_STORAGE_KEY,
  applyTheme,
  readStoredTheme,
  resolveTheme,
  storeTheme,
} from "./theme";

interface FakeStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

function stubWindow(options: { storage: FakeStorage; systemDark: boolean }): void {
  vi.stubGlobal("window", {
    localStorage: options.storage,
    matchMedia: (query: string) => ({
      matches: query === "(prefers-color-scheme: dark)" && options.systemDark,
    }),
  });
}

function memoryStorage(initial: Record<string, string> = {}): FakeStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
  };
}

const throwingStorage: FakeStorage = {
  getItem: () => {
    throw new DOMException("denied", "SecurityError");
  },
  setItem: () => {
    throw new DOMException("quota", "QuotaExceededError");
  },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("theme preference", () => {
  test("with nothing saved the theme follows the system", () => {
    stubWindow({ storage: memoryStorage(), systemDark: true });
    expect(readStoredTheme()).toBeNull();
    expect(resolveTheme()).toBe("dark");

    stubWindow({ storage: memoryStorage(), systemDark: false });
    expect(resolveTheme()).toBe("light");
  });

  test("a saved choice wins over the system in both directions", () => {
    stubWindow({ storage: memoryStorage({ [THEME_STORAGE_KEY]: "light" }), systemDark: true });
    expect(resolveTheme()).toBe("light");

    stubWindow({ storage: memoryStorage({ [THEME_STORAGE_KEY]: "dark" }), systemDark: false });
    expect(resolveTheme()).toBe("dark");
  });

  test("an unknown saved value is ignored", () => {
    stubWindow({ storage: memoryStorage({ [THEME_STORAGE_KEY]: "sepia" }), systemDark: true });
    expect(readStoredTheme()).toBeNull();
    expect(resolveTheme()).toBe("dark");
  });

  test("storeTheme writes the choice that readStoredTheme reads back", () => {
    const storage = memoryStorage();
    stubWindow({ storage, systemDark: false });
    storeTheme("dark");
    expect(storage.data.get(THEME_STORAGE_KEY)).toBe("dark");
    expect(readStoredTheme()).toBe("dark");
  });

  test("a storage that throws neither breaks reading nor writing", () => {
    stubWindow({ storage: throwingStorage, systemDark: true });
    expect(readStoredTheme()).toBeNull();
    expect(() => storeTheme("light")).not.toThrow();
    expect(resolveTheme()).toBe("dark");
  });
});

describe("applyTheme", () => {
  test("toggles the dark class on the document element", () => {
    const classes = new Set<string>();
    vi.stubGlobal("document", {
      documentElement: {
        classList: {
          toggle: (name: string, force: boolean) => (force ? classes.add(name) : classes.delete(name)),
        },
      },
    });

    applyTheme("dark");
    expect([...classes]).toEqual(["dark"]);
    applyTheme("light");
    expect([...classes]).toEqual([]);
  });
});
