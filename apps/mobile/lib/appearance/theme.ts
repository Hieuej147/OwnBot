import { useMemo } from "react";
import { useColorScheme } from "react-native";
import { useCSSVariable } from "uniwind";

const names = {
  background: "--color-background", text: "--color-foreground", card: "--color-card", muted: "--color-muted",
  secondary: "--color-muted-foreground", border: "--color-border", primary: "--color-primary",
  onPrimary: "--color-primary-foreground", error: "--color-destructive",
};
type Theme = Record<keyof typeof names, string>;
const keys = Object.keys(names) as (keyof Theme)[];
const variables = keys.map((key) => names[key]);

/** Colors from global.css for views that cannot take a class: icons, charts, Markdown and navigation. */
export function useTheme(): Theme {
  const values = useCSSVariable(variables);
  return useMemo(() => Object.fromEntries(keys.map((key, index) => [key, String(values[index])])) as Theme, [values]);
}

/** The color names that a bot's page can use, as on the web. The chart colors match the web client's. */
export function usePageTheme(): string {
  const theme = useTheme();
  const scheme = useColorScheme() === "dark" ? "dark" : "light";
  return useMemo(() => {
    const colors = {
      background: theme.background, foreground: theme.text, card: theme.card, "card-foreground": theme.text,
      muted: theme.muted, "muted-foreground": theme.secondary, border: theme.border, primary: theme.primary,
      "primary-foreground": theme.onPrimary, accent: theme.muted, "accent-foreground": theme.text, ring: theme.secondary, radius: "0.55rem",
      "chart-1": "oklch(0.87 0 0)", "chart-2": "oklch(0.556 0 0)", "chart-3": "oklch(0.439 0 0)", "chart-4": "oklch(0.371 0 0)", "chart-5": "oklch(0.269 0 0)",
    };
    return `@layer ownbot-base{:root{color-scheme:${scheme} !important;${Object.entries(colors).map(([name, value]) => `--${name}:${value};`).join("")}}}`;
  }, [scheme, theme]);
}
