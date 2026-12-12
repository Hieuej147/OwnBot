export class SseError extends Error {
  constructor(readonly failure: "event_too_large") {
    super(`server-sent events: ${failure}`);
    this.name = "SseError";
  }
}

/**
 * The `data` of each event of a server-sent event stream (WHATWG HTML §9.2.6): lines end with
 * CRLF, LF or CR; a blank line ends an event; `data:` lines are joined with "\n"; comments
 * (`:` keep-alives) and the other fields are skipped; an event cut off by the end of the stream is
 * dropped. An event, the line still being read included, larger than `maxEventBytes` (UTF-8) fails
 * with SseError: a stream that never ends a line is caught too. Reads the next chunk only when the
 * caller asks for the next event.
 */
export async function* sseData(chunks: AsyncIterable<Uint8Array>, options: { maxEventBytes: number }): AsyncGenerator<string> {
  const max = options.maxEventBytes;
  const decoder = new TextDecoder("utf-8");
  // The line being read (no line break yet).
  let pending = "";
  // A CR ended the previous chunk: an LF opening this one belongs to it.
  let skipLf = false;
  let data: string[] = [];
  let eventBytes = 0;

  for await (const chunk of chunks) {
    let text = decoder.decode(chunk, { stream: true });
    if (skipLf && text.startsWith("\n")) text = text.slice(1);
    skipLf = false;
    // Line breaks are only looked for in the new text: `pending` has none.
    let start = 0;
    for (;;) {
      const cr = text.indexOf("\r", start);
      const lf = text.indexOf("\n", start);
      const end = cr < 0 ? lf : lf < 0 ? cr : Math.min(cr, lf);
      if (end < 0) break;
      const line = pending + text.slice(start, end);
      pending = "";
      start = end + 1;
      if (text[end] === "\r") {
        if (text[start] === "\n") start += 1;
        else if (start === text.length) skipLf = true;
      }
      if (line === "") {
        if (data.length > 0) yield data.join("\n");
        data = [];
        eventBytes = 0;
        continue;
      }
      eventBytes += Buffer.byteLength(line) + 1;
      if (eventBytes > max) throw new SseError("event_too_large");
      if (line === "data" || line.startsWith("data:")) {
        const value = line.slice(5);
        data.push(value.startsWith(" ") ? value.slice(1) : value);
      }
    }
    pending += text.slice(start);
    // A UTF-16 unit is at most 3 UTF-8 bytes: the exact count is needed only near the limit.
    if (eventBytes + pending.length * 3 > max && eventBytes + Buffer.byteLength(pending) > max) {
      throw new SseError("event_too_large");
    }
  }
}
