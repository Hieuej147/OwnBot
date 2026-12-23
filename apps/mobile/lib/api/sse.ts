const MAX_FRAME_LENGTH = 10 * 1024 * 1024;

export interface SseFrame {
  event: string;
  data: string;
  seq?: number;
}

export async function* readSse(response: Response, signal: AbortSignal): AsyncGenerator<SseFrame> {
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
    throw new Error("The server did not return an event stream.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  let buffer = "";
  let event = "message";
  let data: string[] = [];
  let dataLength = 0;
  let seq: number | undefined;
  try {
    while (!signal.aborted) {
      const chunk = await reader.read();
      if (chunk.done || signal.aborted) return;
      buffer += decoder.decode(chunk.value, { stream: true });
      let start = 0;
      for (let end = buffer.indexOf("\n", start); end !== -1; end = buffer.indexOf("\n", start)) {
        const line = buffer.slice(start, end).replace(/\r$/, "");
        start = end + 1;
        if (!line) {
          if (data.length) yield { event, data: data.join("\n"), ...(seq === undefined ? {} : { seq }) };
          event = "message";
          data = [];
          dataLength = 0;
          seq = undefined;
        } else if (line.startsWith("event:")) {
          event = line.slice(6).replace(/^ /, "");
        } else if (line.startsWith("data:")) {
          dataLength += line.length;
          if (dataLength > MAX_FRAME_LENGTH) throw new Error("OwnBot sent an oversized event.");
          data.push(line.slice(5).replace(/^ /, ""));
        } else if (line.startsWith("id:")) {
          const id = line.slice(3).trim();
          const value = Number(id);
          if (/^\d+$/.test(id) && Number.isSafeInteger(value)) seq = value;
        }
        if (signal.aborted) return;
      }
      buffer = buffer.slice(start);
      if (buffer.length + dataLength > MAX_FRAME_LENGTH) throw new Error("OwnBot sent an oversized event.");
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
