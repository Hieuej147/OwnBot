import { rms, voiceRecording } from "@ownbot/client-core";
import { VOICE_MAX_RECORDING_MS } from "@ownbot/contracts";

const SPEECH_LEVEL = 0.012;

export type DictationState = { mode: "idle" | "opening" | "recording" | "transcribing"; seconds: number; error?: string | undefined };
type Audio = { sampleRate: number; close(): Promise<void> };

/** Records one message and turns it into text. It stops by itself at the longest recording the host accepts. */
export function createDictation<Phone extends Audio>(platform: {
  openAudio(onTaken: () => void): Phone;
  openMicrophone(audio: Phone, signal: AbortSignal, onSamples: (samples: Float32Array) => void, onLost: () => void): Promise<unknown>;
  transcribe(recording: ArrayBuffer, signal: AbortSignal): Promise<string>;
  microphoneError(): string; speechError(error: unknown): string;
}, onText: (text: string) => void) {
  let state: DictationState = { mode: "idle", seconds: 0 };
  let active: { lifetime: AbortController; recording: AbortController; audio: Phone; chunks: Float32Array[]; frames: number; heard: boolean } | undefined;
  const listeners = new Set<() => void>();
  const update = (next: DictationState) => {
    if (next.mode === state.mode && next.seconds === state.seconds && next.error === state.error) return;
    state = next;
    listeners.forEach((listener) => listener());
  };
  function finish(error?: string) {
    const ended = active;
    active = undefined;
    ended?.lifetime.abort();
    ended?.recording.abort();
    void ended?.audio.close().catch(() => undefined);
    update({ mode: "idle", seconds: 0, error });
  }
  async function stop() {
    const session = active;
    if (!session || session.recording.signal.aborted) return;
    session.recording.abort();
    if (!session.heard) { finish(session.frames ? "No speech was recognized. Try again." : undefined); return; }
    update({ mode: "transcribing", seconds: state.seconds });
    try {
      const text = (await platform.transcribe(voiceRecording(session.chunks, session.audio.sampleRate), session.lifetime.signal)).trim();
      if (active !== session) return;
      finish(text ? undefined : "No speech was recognized. Try again.");
      if (text) onText(text);
    } catch (error) { if (active === session) finish(platform.speechError(error)); }
  }
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    snapshot: () => state,
    async start() {
      if (active) return;
      const session = { lifetime: new AbortController(), recording: new AbortController(), audio: platform.openAudio(() => finish()), chunks: [] as Float32Array[], frames: 0, heard: false };
      active = session;
      update({ mode: "opening", seconds: 0 });
      try {
        await platform.openMicrophone(session.audio, session.recording.signal, (samples) => {
          if (active !== session || session.recording.signal.aborted) return;
          session.chunks.push(samples);
          session.frames += samples.length;
          session.heard ||= rms(samples) > SPEECH_LEVEL;
          const ms = session.frames * 1000 / session.audio.sampleRate;
          update({ mode: "recording", seconds: Math.floor(ms / 1000) });
          if (ms >= VOICE_MAX_RECORDING_MS) void stop();
        }, () => { if (active === session) finish("The microphone disconnected."); });
        if (active === session && !session.recording.signal.aborted) update({ mode: "recording", seconds: state.seconds });
      } catch { if (active === session) finish(platform.microphoneError()); }
    },
    stop,
    cancel: () => finish(),
  };
}
