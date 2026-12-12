import { expect, test, vi } from "vitest";
import { createDictation } from "./dictation";

function setup(transcribe: (recording: ArrayBuffer, signal: AbortSignal) => Promise<string> = async () => " Xin chào ") {
  let samples!: (data: Float32Array) => void;
  let lost!: () => void;
  let microphone!: AbortSignal;
  const onText = vi.fn();
  const close = vi.fn(async () => {});
  const dictation = createDictation({
    openAudio: () => ({ sampleRate: 16_000, close }),
    openMicrophone: async (_audio, signal, onSamples, onLost) => { microphone = signal; samples = onSamples; lost = onLost; },
    transcribe, microphoneError: () => "No microphone", speechError: () => "No speech server",
  }, onText);
  const speak = (seconds: number, level = 0.2) => samples(new Float32Array(16_000 * seconds).fill(level));
  return { dictation, onText, close, speak, lose: () => lost(), microphone: () => microphone };
}

test("puts the recognized text in the message and closes the microphone", async () => {
  const { dictation, onText, close, speak, microphone } = setup();
  await dictation.start();
  speak(2);
  expect(dictation.snapshot()).toMatchObject({ mode: "recording", seconds: 2 });
  await dictation.stop();
  expect(onText).toHaveBeenCalledExactlyOnceWith("Xin chào");
  expect(microphone().aborted).toBe(true);
  expect(close).toHaveBeenCalledOnce();
  expect(dictation.snapshot().mode).toBe("idle");
});

test("a silent recording is not sent", async () => {
  const transcribe = vi.fn(async () => "noise");
  const { dictation, onText, speak } = setup(transcribe);
  await dictation.start();
  speak(1, 0);
  await dictation.stop();
  expect(transcribe).not.toHaveBeenCalled();
  expect(onText).not.toHaveBeenCalled();
  expect(dictation.snapshot().error).toMatch(/No speech/);
});

test("stops at the longest recording the host accepts", async () => {
  const transcribe = vi.fn(async () => "long");
  const { dictation, speak, onText } = setup(transcribe);
  await dictation.start();
  speak(30);
  await vi.waitFor(() => expect(onText).toHaveBeenCalledWith("long"));
  speak(1);
  expect(transcribe).toHaveBeenCalledOnce();
});

test("a cancelled transcription never reaches the message", async () => {
  let answer!: (text: string) => void;
  const { dictation, onText, speak } = setup(() => new Promise((resolve) => { answer = resolve; }));
  await dictation.start();
  speak(1);
  const stopped = dictation.stop();
  dictation.cancel();
  answer("late");
  await stopped;
  expect(onText).not.toHaveBeenCalled();
  expect(dictation.snapshot()).toEqual({ mode: "idle", seconds: 0, error: undefined });
});

test("a lost microphone ends the recording with a reason", async () => {
  const { dictation, lose } = setup();
  await dictation.start();
  lose();
  expect(dictation.snapshot()).toMatchObject({ mode: "idle", error: "The microphone disconnected." });
});
