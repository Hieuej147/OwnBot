/** Keeps a UTF-16 budget without cutting a surrogate pair. */
export function historyTextPrefix(text: string, limit: number): string {
  const prefix = text.slice(0, Math.max(0, limit));
  return /[\uD800-\uDBFF]$/.test(prefix) ? prefix.slice(0, -1) : prefix;
}

export function historyTextExcerpt(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const marker = "\n[… middle omitted …]\n";
  if (limit <= marker.length + 2) return historyTextPrefix(text, limit);
  const head = Math.ceil((limit - marker.length) / 2);
  const tail = text.slice(text.length - (limit - marker.length - head)).replace(/^[\uDC00-\uDFFF]/, "");
  return historyTextPrefix(text, head) + marker + tail;
}
