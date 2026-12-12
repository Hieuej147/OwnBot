import { readA2uiActionLabel } from "@ownbot/contracts";

export const BOT_PREVIEW_MAX_LENGTH = 120;

const ELLIPSIS = "…";
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * One line of plain text for the bot inbox: whitespace and control characters collapse to single
 * spaces, and anything longer than BOT_PREVIEW_MAX_LENGTH UTF-16 units is cut at a grapheme
 * boundary (an emoji or an accented letter is never split) and ends with an ellipsis. Null when
 * nothing printable is left. The text is shown by React as text, never as markup; markdown
 * syntax in it is left as written.
 */
export function botPreview(text: string | null): string | null {
  if (text === null) return null;
  const line = (readA2uiActionLabel(text) ?? text).replace(/[\p{Cc}\s]+/gu, " ").trim();
  if (line === "") return null;
  if (line.length <= BOT_PREVIEW_MAX_LENGTH) return line;

  const budget = BOT_PREVIEW_MAX_LENGTH - ELLIPSIS.length;
  let kept = "";
  for (const { segment } of segmenter.segment(line)) {
    if (kept.length + segment.length > budget) break;
    kept += segment;
  }
  return `${kept.trimEnd()}${ELLIPSIS}`;
}
