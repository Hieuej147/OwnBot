import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { SseError, sseData } from "./sse.ts";

const encoder = new TextEncoder();

async function* chunksOf(parts: readonly (string | Uint8Array)[]): AsyncGenerator<Uint8Array> {
  for (const part of parts) yield typeof part === "string" ? encoder.encode(part) : part;
}

async function all(parts: readonly (string | Uint8Array)[], maxEventBytes = 1024): Promise<string[]> {
  const out: string[] = [];
  for await (const data of sseData(chunksOf(parts), { maxEventBytes })) out.push(data);
  return out;
}

describe("sseData", () => {
  test("LF, CRLF and CR line ends, mixed in one stream", async () => {
    expect(await all(["data: a\n\ndata: b\r\n\r\ndata: c\r\rdata: d\n\r\n"])).toEqual(["a", "b", "c", "d"]);
  });

  test("multi-line data joins with LF; comments, other fields and one leading space are handled per spec", async () => {
    expect(await all([": keep-alive\n\nevent: x\nid: 7\nretry: 10\ndata:  two spaces\ndata:none\ndata\n\n"])).toEqual([
      " two spaces\nnone\n",
    ]);
  });

  test("an event with no data line yields nothing; an event cut off by the end is dropped", async () => {
    expect(await all([": ping\n\nevent: x\n\ndata: kept\n\ndata: cut"])).toEqual(["kept"]);
  });

  test("a CR LF pair split between two chunks is one line end", async () => {
    expect(await all(["data: a\r", "\n\r", "\ndata: b\r\n\r\n"])).toEqual(["a", "b"]);
  });

  test("a multibyte character split between chunks is decoded whole", async () => {
    const bytes = encoder.encode("data: Hà Nội 🌤\n\n");
    expect(await all([bytes.slice(0, 9), bytes.slice(9, 20), bytes.slice(20)])).toEqual(["Hà Nội 🌤"]);
  });

  test("property: however the stream is cut into chunks, the events are the same", async () => {
    const event = fc.array(fc.stringMatching(/^[^\r\n]*$/), { minLength: 1, maxLength: 3 });
    await fc.assert(
      fc.asyncProperty(
        fc.array(event, { maxLength: 6 }),
        fc.constantFrom("\n", "\r\n", "\r"),
        fc.array(fc.nat(), { maxLength: 8 }),
        async (events, eol, cuts) => {
          const text = events.map((lines) => lines.map((line) => `data: ${line}${eol}`).join("") + eol).join("");
          const bytes = encoder.encode(text);
          const points = [...new Set(cuts.map((cut) => cut % (bytes.length + 1)))].sort((a, b) => a - b);
          const parts = [0, ...points].map((from, index) => bytes.slice(from, [...points, bytes.length][index]));
          expect(await all(parts, 1_000_000)).toEqual(events.map((lines) => lines.join("\n")));
        },
      ),
      { numRuns: 300 },
    );
  });

  test("an event past the limit fails, counted in UTF-8 bytes", async () => {
    await expect(all([`data: ${"é".repeat(60)}\n\n`], 100)).rejects.toThrow(SseError);
    expect(await all([`data: ${"e".repeat(60)}\n\n`], 100)).toEqual(["e".repeat(60)]);
  });

  test("several lines of one event add up against the limit", async () => {
    await expect(all([`${"data: 1234567890\n".repeat(10)}\n`], 100)).rejects.toMatchObject({ failure: "event_too_large" });
  });

  test("a line that never ends fails once it alone is past the limit, before the stream ends", async () => {
    let pulled = 0;
    async function* endless(): AsyncGenerator<Uint8Array> {
      yield encoder.encode("data: ");
      for (;;) {
        pulled += 1;
        yield encoder.encode("x".repeat(64));
      }
    }
    const reading = (async () => {
      for await (const _ of sseData(endless(), { maxEventBytes: 1000 })) void _;
    })();
    await expect(reading).rejects.toMatchObject({ failure: "event_too_large" });
    expect(pulled).toBeLessThan(20);
  });

  test("the next chunk is read only when the next event is asked for", async () => {
    let pulled = 0;
    async function* counted(): AsyncGenerator<Uint8Array> {
      for (const part of ["data: 1\n\n", "data: 2\n\n", "data: 3\n\n"]) {
        pulled += 1;
        yield encoder.encode(part);
      }
    }
    const events = sseData(counted(), { maxEventBytes: 100 });
    expect((await events.next()).value).toBe("1");
    expect(pulled).toBe(1);
    expect((await events.next()).value).toBe("2");
    expect(pulled).toBe(2);
  });
});
