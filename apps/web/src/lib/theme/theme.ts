export type Theme = "light" | "dark";

export const THEME_STORAGE_KEY = "ownbot-theme";

// index.html carries a copy of the first two steps (stored value, else system) that runs before
// the first paint; keep the key and the class name there in sync with this file.
const DARK_CLASS = "dark";

/** The saved choice, or null when there is none or storage cannot be read (private mode, blocked). */
export function readStoredTheme(): Theme | null {
  try {
    const value = window.localStorage.getItem(THEME_STORAGE_KEY);
    return value === "light" || value === "dark" ? value : null;
  } catch {
    return null;
  }
}

/** Saves the choice; a storage that refuses writes only costs the preference, never the UI. */
export function storeTheme(theme: Theme): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Not persisted: the theme still applies for this page.
  }
}

export function systemQuery(): MediaQueryList {
  return window.matchMedia("(prefers-color-scheme: dark)");
}

function systemTheme(): Theme {
  return systemQuery().matches ? "dark" : "light";
}

/** Theme in effect: the saved choice, else the system's. */
export function resolveTheme(): Theme {
  return readStoredTheme() ?? systemTheme();
}

/** Puts the theme on <html>, where the `.dark` token overrides in styles/index.css pick it up. */
export function applyTheme(theme: Theme): void {
  document.documentElement.classList.toggle(DARK_CLASS, theme === "dark");
}
