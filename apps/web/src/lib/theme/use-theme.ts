import { useEffect, useState } from "react";
import { applyTheme, readStoredTheme, resolveTheme, storeTheme, systemQuery, type Theme } from "./theme";

/** The current theme and a toggle. Without a saved choice the theme follows the system live. */
export function useTheme(): { theme: Theme; toggleTheme: () => void } {
  const [theme, setTheme] = useState<Theme>(resolveTheme);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  useEffect(() => {
    const query = systemQuery();
    const follow = () => {
      if (readStoredTheme() === null) setTheme(query.matches ? "dark" : "light");
    };
    query.addEventListener("change", follow);
    return () => query.removeEventListener("change", follow);
  }, []);

  function toggleTheme(): void {
    const next = theme === "dark" ? "light" : "dark";
    storeTheme(next);
    setTheme(next);
  }

  return { theme, toggleTheme };
}
