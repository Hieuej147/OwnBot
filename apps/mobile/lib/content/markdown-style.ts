import type { MarkdownStyle } from "react-native-enriched-markdown";

type Colors = Record<"text" | "secondary" | "primary" | "muted" | "border" | "card" | "background", string>;

/** The renderer fills a missing color with one made for a light page, so set each one. */
export function markdownStyle(theme: Colors) {
  const heading = { color: theme.text };
  return {
    paragraph: { color: theme.text, fontSize: 16, lineHeight: 24 },
    h1: heading, h2: heading, h3: heading, h4: heading, h5: heading, h6: heading,
    link: { color: theme.primary, underline: true },
    code: { color: theme.text, backgroundColor: theme.muted, borderColor: theme.border },
    blockquote: { color: theme.secondary, backgroundColor: theme.card, borderColor: theme.border },
    table: { color: theme.text, headerTextColor: theme.text, headerBackgroundColor: theme.muted,
      borderColor: theme.border, rowEvenBackgroundColor: theme.card, rowOddBackgroundColor: theme.background },
    list: { color: theme.text, lineHeight: 24, bulletColor: theme.secondary, markerColor: theme.secondary },
    taskList: { checkedColor: theme.primary, checkmarkColor: theme.background, checkedTextColor: theme.secondary, borderColor: theme.secondary },
    thematicBreak: { color: theme.border },
  } satisfies MarkdownStyle;
}
