import { expect, test, vi } from "vitest";
import { createVoiceCall } from "./call";

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

function harness() {
  let samples: (data: Float32Array) => void = () => {};
  let deadline: (() => void) | undefined;
  let lost: () => void = () => {};
  let playbackSignal: AbortSignal | undefined;
  let microphoneSignal: AbortSignal | undefined;
  const sent = gate();
  const began = gate();
  const transcripts = vi.fn(async () => "Xin chào bạn");
  const render = vi.fn(async () => new ArrayBuffer(2));
  const close = vi.fn(async () => {});
  const done = vi.fn();
  const call = createVoiceCall({
    botId: "bot", threadId: () => "thread",
    send: async () => sent.release(), onClosed: done,
  }, {
    openAudio: () => ({ sampleRate: 16_000, close } as unknown as AudioContext),
    openMicrophone: async (_audio, signal, onSamples, onLost) => {
      samples = onSamples;
      lost = onLost;
      microphoneSignal = signal;
      return { mute: () => {} };
    },
    createOutput: () => ({
      level: () => 0.02,
      play: (_bytes, signal, started) => {
        playbackSignal = signal;
        started?.();
        began.release();
        return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      },
    }),
    holdCallLock: async () => {},
    speakVoice: render,
    transcribeVoice: transcripts,
    now: () => 1000,
    secure: () => true,
    deadline: (callback) => {
      deadline = callback;
      return () => { if (deadline === callback) deadline = undefined; };
    },
  });
  return {
    call, close, done, sent: sent.promise, began: began.promise, render, transcripts,
    audio(level: number, frames: number) {
      const audio = new Float32Array(1600).fill(level);
      for (let index = 0; index < frames; index++) samples(audio);
    },
    playbackStopped: () => playbackSignal?.aborted,
    micReleased: () => microphoneSignal?.aborted,
    loseMicrophone: () => lost(),
    timeOut: () => deadline?.(),
  };
}

test("keeps short pauses together, speaks completed sentences and stops playback at interruption", async () => {
  const h = harness();
  await h.call.start();
  h.audio(0.2, 4);
  h.audio(0, 4);
  expect(h.transcripts).not.toHaveBeenCalled();
  h.audio(0.2, 4);
  h.audio(0, 10);
  await h.sent;
  expect(h.call.snapshot()).toMatchObject({ phase: "thinking", heard: "Xin chào bạn" });

  h.call.reply({ finished: false, messages: [{
    id: "reply", text: "Xin chào. Tôi khỏe! Còn một câu", complete: false, visual: false,
  }] });
  await h.began;
  expect(h.call.snapshot()).toMatchObject({ phase: "speaking", spoken: "Xin chào." });
  expect(h.render.mock.calls).toHaveLength(2);
  h.audio(0.2, 4);
  expect(h.playbackStopped()).toBe(true);
  expect(h.call.snapshot()).toMatchObject({ phase: "listening", interrupted: true });
  h.call.end();
  expect(h.micReleased()).toBe(true);
  expect(h.close).toHaveBeenCalledTimes(1);
  expect(h.done).toHaveBeenCalledTimes(1);
});

type Call = ReturnType<typeof createVoiceCall>;

function reaches(call: Call, matches: (state: ReturnType<Call["snapshot"]>) => boolean) {
  return new Promise<void>((resolve) => {
    if (matches(call.snapshot())) { resolve(); return; }
    const stop = call.subscribe(() => { if (matches(call.snapshot())) { stop(); resolve(); } });
  });
}

test("a noise without words resumes the reply it paused", async () => {
  const h = harness();
  await h.call.start();
  h.audio(0.2, 4);
  h.audio(0, 10);
  await h.sent;

  h.transcripts.mockResolvedValue("");
  h.audio(0.2, 4);
  expect(h.call.snapshot()).toMatchObject({ phase: "listening", interrupted: true });
  h.audio(0, 10);
  await reaches(h.call, (state) => state.phase !== "transcribing");
  expect(h.call.snapshot()).toMatchObject({ phase: "thinking", interrupted: false });

  h.call.reply({ finished: true, messages: [{
    id: "reply", text: "Xin chào. Tôi khỏe! Hẹn gặp lại.", complete: true, visual: false,
  }] });
  await reaches(h.call, (state) => state.spoken === "Xin chào.");
  h.audio(0.2, 4);
  h.audio(0, 10);
  // The sentence that was cut off is skipped, so an echo cannot replay it forever.
  await reaches(h.call, (state) => state.spoken === "Tôi khỏe!");
  expect(h.call.snapshot().phase).toBe("speaking");

  h.audio(0.2, 4);
  expect(h.call.snapshot().phase).toBe("listening");
  h.call.mute();
  await reaches(h.call, (state) => state.spoken === "Hẹn gặp lại.");
  h.call.end();
});

test("stopping a reply by hand drops the rest and hears the next turn", async () => {
  const h = harness();
  await h.call.start();
  h.audio(0.2, 4);
  h.audio(0, 9);
  await h.sent;
  h.call.reply({ messages: [{ id: "a", text: "First sentence. Second sentence.", complete: true, visual: false }], finished: true });
  await h.began;
  h.call.interrupt();
  expect(h.playbackStopped()).toBe(true);
  expect(h.call.snapshot()).toMatchObject({ phase: "listening", interrupted: true });
  h.audio(0.2, 4);
  h.audio(0, 9);
  await vi.waitFor(() => expect(h.transcripts).toHaveBeenCalledTimes(2));
  h.call.end();
});

test("on-screen input blocks speech capture and microphone loss closes immediately", async () => {
  const h = harness();
  await h.call.start();
  h.call.wait([]);
  await h.began;
  expect(h.call.snapshot().spoken).toBe("I need an answer on the screen.");
  h.audio(0.3, 6);
  h.audio(0, 10);
  expect(h.transcripts).not.toHaveBeenCalled();
  h.call.answered();
  expect(h.call.snapshot().phase).toBe("thinking");
  h.loseMicrophone();
  expect(h.call.snapshot()).toMatchObject({ phase: "ended", issue: "The microphone disconnected." });
  expect(h.micReleased()).toBe(true);
  h.timeOut();
  expect(h.call.snapshot().failures).toBe(1);
});
