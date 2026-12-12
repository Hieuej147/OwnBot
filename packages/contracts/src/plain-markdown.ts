/**
 * Remove display markers from short Markdown excerpts while retaining the metadata on each
 * segment. Match over the joined text so a search highlight can split any inline construct.
 */
export function plainMarkdown<T extends { text: string }>(segments: readonly T[], excerpt = false): T[] {
  const text = segments.map((segment) => segment.text).join("");
  const hidden = new Uint8Array(text.length);
  const code = new Uint8Array(text.length);
  const hide = (start: number, end: number) => hidden.fill(1, start, end);

  for (const match of text.matchAll(/^ {0,3}(`{3,}|~{3,})[^\n]*(?:\n|$)/gm)) {
    hide(match.index, match.index + match[0].length);
  }
  for (const match of text.matchAll(/(?<![\\`])(`+)([^`\n]+)\1(?!`)/g)) {
    const start = match.index;
    const end = start + match[0].length;
    if (hidden[start]) continue;
    code.fill(1, start, end);
    hide(start, start + match[1]!.length);
    hide(end - match[1]!.length, end);
  }
  for (const match of text.matchAll(/^ {0,3}(?:#{1,6}[ \t]+|>+[ \t]*|(?:[-+*]|\d{1,9}[.)])[ \t]+)/gm)) {
    hide(match.index, match.index + match[0].length);
  }
  for (const match of text.matchAll(/(?<!\\)!?\[([^\]\n]*)\]\([^\n)]*\)/g)) {
    if (code[match.index]) continue;
    const labelStart = match.index + (match[0].startsWith("!") ? 2 : 1);
    hide(match.index, labelStart);
    hide(labelStart + match[1]!.length, match.index + match[0].length);
  }
  // Emphasis markers must touch the text. In particular, spaced multiplication and underscores
  // inside identifiers have no emphasis delimiters.
  for (const pattern of [
    /(?<![\\*])(\*{1,3})(?![\s*])[^*\n]*?[^\s*]\1(?!\*)/g,
    /(?<![\\\p{L}\p{N}_])(_{1,3})(?![\s_])[^_\n]*?[^\s_]\1(?![\p{L}\p{N}_])/gu,
    /(?<![\\~])(~~)(?![\s~])[^~\n]*?[^\s~]\1(?!~)/g,
  ]) {
    for (const match of text.matchAll(pattern)) {
      const start = match.index;
      const end = start + match[0].length;
      const width = match[1]!.length;
      if (code[start] || code[end - width]) continue;
      hide(start, start + width);
      hide(end - width, end);
    }
  }
  if (excerpt) {
    // A search fragment can start or end inside a bold span.
    for (const match of text.matchAll(/(?<![\\*])(?:(?<=\S)\*{2,3}(?=\s|$)|(?<=^|\s)\*{2,3}(?=[\p{L}\p{N}]))/gu)) {
      if (!code[match.index]) hide(match.index, match.index + match[0].length);
    }
  }

  let offset = 0;
  return segments.flatMap((segment) => {
    let kept = "";
    for (let index = 0; index < segment.text.length; index++) {
      if (!hidden[offset + index]) kept += segment.text[index];
    }
    offset += segment.text.length;
    return kept ? [{ ...segment, text: kept }] : [];
  });
}
