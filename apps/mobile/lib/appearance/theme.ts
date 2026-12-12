import { useMemo } from "react";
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
