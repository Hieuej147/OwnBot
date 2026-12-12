/** What a known secret is replaced with in tool output. */
export const REDACTED = "[REDACTED]";

/** The secrets worth matching: non-empty, longest first (a longer one may contain a shorter one). */
function usable(secrets: readonly string[]): string[] {
  return [...new Set(secrets.filter((secret) => secret.length > 0))].sort((a, b) => b.length - a.length);
}

/** The secrets found in `text`, left to right, the longest at each place, never overlapping. */
function matches(text: string, secrets: readonly string[]): Array<{ start: number; end: number }> {
  const found: Array<{ start: number; end: number }> = [];
  if (secrets.length === 0) return found;
  for (let index = 0; index < text.length; ) {
    const secret = secrets.find((candidate) => text.startsWith(candidate, index));
    if (secret === undefined) {
      index += 1;
      continue;
    }
    found.push({ start: index, end: index + secret.length });
    index += secret.length;
  }
  return found;
}

/** `text[0, end)` with each found secret replaced by REDACTED. */
function replaced(text: string, found: ReadonlyArray<{ start: number; end: number }>, end: number): string {
  let result = "";
  let at = 0;
  for (const match of found) {
    if (match.start >= end) break;
    result += text.slice(at, match.start) + REDACTED;
    at = match.end;
  }
  return result + text.slice(at, end);
}

/** `text` with every occurrence of each of `secrets` replaced by REDACTED (leftmost, longest first). */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  return replaced(text, matches(text, usable(secrets)), text.length);
}

/** `index`, or one less when it would cut between the halves of a surrogate pair. */
const safeCut = (text: string, index: number): number => {
  if (index <= 0 || index >= text.length) return index;
  const code = text.charCodeAt(index - 1);
  return code >= 0xd800 && code <= 0xdbff ? index - 1 : index;
};

/**
 * Redacts known secrets from a stream of text pieces, also when a secret is split across pieces:
 * the last (longest secret - 1) code units are held back, unredacted, until the next piece or
 * `end`, so every secret that starts in the text given out was whole when it was searched. The
 * output of any split equals redactSecrets of the whole text. Never cuts a surrogate pair.
 */
export function createStreamRedactor(secrets: readonly string[]): { push(text: string): string; end(): string } {
  const known = usable(secrets);
  const hold = known.length === 0 ? 0 : known[0]!.length - 1;
  let held = "";
  return {
    push(text) {
      const raw = held + text;
      const found = matches(raw, known);
      let cut = safeCut(raw, Math.max(0, raw.length - hold));
      // A secret found across the cut is whole: it goes out (redacted) with the text before it.
      const across = found.find((match) => match.start < cut && match.end > cut);
      if (across) cut = across.end;
      held = raw.slice(cut);
      return replaced(raw, found, cut);
    },
    end() {
      const rest = redactSecrets(held, known);
      held = "";
      return rest;
    },
  };
}
