// Adapted from shadcn/ui registry/base-nova/hooks/use-highlighted-code.ts (MIT, © shadcn).
import * as React from "react";

import type { Highlighter } from "../lib/highlighter";

/** Coloring blocks the page, so very long code stays plain. */
const MAX_HIGHLIGHTED_CHARS = 50_000;

/** The code as one React node per line: plain text first, colored once the language is loaded. */
export function useHighlightedCode(value: string, language: string) {
  // A trailing newline would render as an extra empty line.
  const code = value.endsWith("\n") ? value.slice(0, -1) : value;
  const [loaded, setLoaded] = React.useState<{
    language: string;
    highlighter: Highlighter | null;
  } | null>(null);
  const highlighter = loaded?.language === language && code.length <= MAX_HIGHLIGHTED_CHARS ? loaded.highlighter : null;

  React.useEffect(() => {
    if (!language) return;
    let cancelled = false;

    import("../lib/highlighter").then(({ loadHighlighter }) => loadHighlighter(language))
      .then((next) => {
        if (!cancelled) {
          setLoaded({ language, highlighter: next });
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [language]);

  // The complete lines, highlighted. While the code streams, only the new
  // lines are tokenized, starting from the grammar state of the last one.
  const [done, setDone] = React.useState<{
    highlighter: Highlighter | null;
    text: string;
    lines: React.ReactNode[];
    state?: Parameters<Highlighter["highlight"]>[1];
  }>({ highlighter: null, text: "", lines: [] });

  let next = done;

  if (next.highlighter !== highlighter || !code.startsWith(next.text)) {
    next = { highlighter, text: "", lines: [] };
  }

  const end = code.lastIndexOf("\n") + 1;

  if (highlighter && end > next.text.length) {
    const result = highlighter.highlight(
      code.slice(next.text.length, end - 1),
      next.state
    );

    next = {
      highlighter,
      text: code.slice(0, end),
      lines: [...next.lines, ...result.lines],
      state: result.state,
    };
  }

  if (next !== done) {
    setDone(next);
  }

  // The last line is still being written, so it is tokenized on every render.
  const tail = code.slice(end);

  return React.useMemo(() => {
    if (!highlighter) {
      return code.split("\n");
    }

    return [...next.lines, highlighter.highlight(tail, next.state).lines[0]];
  }, [code, highlighter, next, tail]);
}
