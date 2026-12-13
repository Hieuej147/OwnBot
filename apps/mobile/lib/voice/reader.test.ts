import { expect, test, vi } from "vitest";
import { createReader } from "./reader";

function setup() {
  const clips: { end: () => void; signal: AbortSignal }[] = [];
  const close = vi.fn(async () => {});
  const speak = vi.fn(async () => new ArrayBuffer(2));
  const reader = createReader({
    openAudio: () => ({ sampleRate: 16_000, close }), speak, speechError: () => "No speech server",
    createOutput: () => ({ level: () => 0, play: (_bytes, signal) => new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
      clips.push({ end: resolve, signal });
    }) }),
  });
  return { reader, clips, close, speak };
}

test("reads a message to its end and releases the speaker", async () => {
  const { reader, clips, close, speak } = setup();
  reader.read("m1", "First part. Second part.");
  expect(reader.snapshot().messageId).toBe("m1");
  for (const index of [0, 1]) {
    await vi.waitFor(() => expect(clips).toHaveLength(index + 1));
    clips[index]!.end();
  }
  await vi.waitFor(() => expect(reader.snapshot().messageId).toBeUndefined());
  expect(speak).toHaveBeenCalledTimes(2);
  expect(close).toHaveBeenCalledOnce();
});

test("a second message stops the first", async () => {
  const { reader, clips } = setup();
  reader.read("m1", "First.");
  await vi.waitFor(() => expect(clips).toHaveLength(1));
  reader.read("m2", "Second.");
  expect(clips[0]!.signal.aborted).toBe(true);
  expect(reader.snapshot().messageId).toBe("m2");
});

test("says why it stopped", async () => {
  const { reader, speak } = setup();
  speak.mockRejectedValueOnce(new Error("offline"));
  reader.read("m1", "First.");
  await vi.waitFor(() => expect(reader.snapshot()).toEqual({ error: "No speech server" }));
});
