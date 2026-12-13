import { expect, test } from "vitest";
import { markdownStyle } from "./markdown-style";

const theme = { text: "#text", secondary: "#secondary", primary: "#primary", muted: "#muted", border: "#border", card: "#card", background: "#background" };

// The renderer fills a missing color with one made for a light page.
test("every part of a reply takes its colors from the theme", () => {
  const style = markdownStyle(theme);
  for (const part of ["paragraph", "h1", "h2", "h3", "h4", "h5", "h6", "list", "code", "table"] as const) expect(style[part], part).toMatchObject({ color: "#text" });
  expect(style.blockquote).toMatchObject({ color: "#secondary", backgroundColor: "#card", borderColor: "#border" });
  expect(style.code).toMatchObject({ backgroundColor: "#muted", borderColor: "#border" });
  expect(style.thematicBreak).toEqual({ color: "#border" });
  expect(style.taskList).toMatchObject({ checkedColor: "#primary", checkmarkColor: "#background", checkedTextColor: "#secondary", borderColor: "#secondary" });
});
