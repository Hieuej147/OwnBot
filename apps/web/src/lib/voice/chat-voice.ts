import type { DictationAdapter, SpeechSynthesisAdapter } from "@assistant-ui/core";
import { VOICE_MAX_RECORDING_MS, VOICE_MAX_TEXT } from "@ownbot/contracts";
import { speakableText, speechChunks, splitSpeech } from "@ownbot/client-core";
import { speakVoice, transcribeVoice } from "../../api/voice";
import { createOutput, microphoneError, openAudio, openMicrophone, rms, speechError, wavRecording } from "./audio";
import { createPlayback } from "./playback";

const idle = { mode: "idle", level: 0, elapsed: 0, error: null } as const;
type Meter = { mode: "idle" | "opening" | "recording" | "transcribing"; level: number; elapsed: number; error: string | null };
type VoiceTarget = { botId: string; threadId?: string | undefined };

export function createChatVoice(resolveTarget: () => VoiceTarget, isCallActive: () => boolean) {
  let meter: Meter = idle;
  let dictation: DictationAdapter.Session | undefined;
  let playing: SpeechSynthesisAdapter.Utterance | undefined;
  let voiceDraft = false;
  const listeners = new Set<() => void>();
  const update = (next: Meter) => { meter = next; listeners.forEach((listener) => listener()); };

  const dictationAdapter: DictationAdapter = {
    listen() {
      playing?.cancel();
      dictation?.cancel();
      const target = resolveTarget();
      const lifetime = new AbortController();
      const recording = new AbortController();
      const buffers: Float32Array[] = [];
      const starts = new Set<() => void>();
      const results = new Set<(value: DictationAdapter.Result) => void>();
      const ends = new Set<(value: DictationAdapter.Result) => void>();
      let audio: AudioContext | undefined;
      let frames = 0;
      let hasSpeech = false;
      const finish = (reason: "stopped" | "cancelled" | "error", error: string | null = null) => {
        recording.abort();
        if (audio && audio.state !== "closed") void audio.close().catch(() => {});
        if (session.status.type === "ended") return;
        session.status = { type: "ended", reason };
        if (dictation === session) {
          dictation = undefined;
          update({ ...idle, error });
        }
        ends.forEach((end) => end({ transcript: "", isFinal: true }));
      };
      const session: DictationAdapter.Session = {
        status: { type: "starting" },
        async stop() {
          if (session.status.type === "ended" || recording.signal.aborted) return;
          recording.abort();
          if (!audio || !frames || !hasSpeech) { finish("stopped"); return; }
          update({ ...meter, mode: "transcribing", level: 0 });
          try {
            const clip = wavRecording(buffers, audio.sampleRate);
            buffers.length = 0;
            const transcript = await transcribeVoice(target.botId, target.threadId, clip, lifetime.signal);
            if (!lifetime.signal.aborted && transcript.trim()) {
              voiceDraft = true;
              results.forEach((result) => result({ transcript, isFinal: true }));
            }
            finish("stopped", transcript.trim() ? null : "No speech was recognized. Try again.");
          } catch (error) {
            if (!lifetime.signal.aborted) finish("error", speechError(error));
          }
        },
        cancel() { lifetime.abort(); buffers.length = 0; finish("cancelled"); },
        onSpeechStart(callback) { starts.add(callback); return () => { starts.delete(callback); }; },
        onSpeech(callback) { results.add(callback); return () => { results.delete(callback); }; },
        onSpeechEnd(callback) { ends.add(callback); return () => { ends.delete(callback); }; },
      };
      dictation = session;
      update({ ...idle, mode: "opening" });
      void (async () => {
        try {
          if (isCallActive()) throw new Error("End the call before dictating a message.");
          if (!globalThis.isSecureContext) throw new Error("Open OwnBot over HTTPS to use the microphone.");
          audio = openAudio();
          const sampleRate = audio.sampleRate;
          await openMicrophone(audio, recording.signal, (samples) => {
            buffers.push(samples);
            frames += samples.length;
            const elapsed = frames * 1000 / sampleRate;
            const level = rms(samples);
            hasSpeech ||= level > 0.012;
            update({ mode: "recording", level, elapsed, error: null });
            if (elapsed >= VOICE_MAX_RECORDING_MS) void session.stop();
          }, () => finish("error", "The microphone disconnected."));
          recording.signal.throwIfAborted();
          session.status = { type: "running" };
          update({ ...idle, mode: "recording" });
          starts.forEach((start) => start());
        } catch (error) {
          if (!recording.signal.aborted) finish("error", microphoneError(error));
        }
      })();
      return session;
    },
  };

  const speechAdapter: SpeechSynthesisAdapter = {
    speak(text) {
      playing?.cancel();
      dictation?.cancel();
      const target = resolveTarget();
      const subscribers = new Set<() => void>();
      let audio: AudioContext | undefined;
      const notify = () => subscribers.forEach((listener) => listener());
      const finish = (reason: "finished" | "cancelled" | "error", error?: string) => {
        if (utterance.status.type === "ended") return;
        utterance.status = { type: "ended", reason, error };
        if (playing === utterance) playing = undefined;
        if (audio) void audio.close().catch(() => {});
        if (error) update({ ...idle, error });
        notify();
      };
      let playback: ReturnType<typeof createPlayback> | undefined;
      const utterance: SpeechSynthesisAdapter.Utterance = {
        status: { type: "starting" },
        cancel() { playback?.stop(); finish("cancelled"); },
        subscribe(listener) { subscribers.add(listener); return () => { subscribers.delete(listener); }; },
      };
      playing = utterance;
      try {
        if (isCallActive()) throw new Error("End the call before reading a message aloud.");
        audio = openAudio();
        const output = createOutput(audio);
        playback = createPlayback({
          render: (sentence, signal) => speakVoice(target.botId, target.threadId, sentence, signal),
          play: output.play,
          onStart() { utterance.status = { type: "running" }; notify(); },
          onIdle: () => finish("finished"),
          onError: (error) => finish("error", speechError(error)),
        });
        const sentences = splitSpeech(text, true).sentences.flatMap((sentence) => speechChunks(speakableText(sentence), VOICE_MAX_TEXT));
        if (sentences.length) playback.push(sentences);
        else queueMicrotask(() => finish("finished"));
      } catch (error) {
        queueMicrotask(() => finish("error", error instanceof Error && isCallActive() ? error.message : "Could not start audio playback."));
      }
      return utterance;
    },
  };

  return {
    dictationAdapter, speechAdapter,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    snapshot: () => meter,
    takeVoiceDraft() { const marked = voiceDraft; voiceDraft = false; return marked ? true as const : undefined; },
    markVoiceDraft() { voiceDraft = true; },
    clearVoiceDraft() { voiceDraft = false; },
    pause() { dictation?.cancel(); playing?.cancel(); },
    cancelDictation() { dictation?.cancel(); },
  };
}

export type ChatVoice = ReturnType<typeof createChatVoice>;
