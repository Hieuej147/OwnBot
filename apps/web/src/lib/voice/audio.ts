import { VOICE_MAX_RECORDING_MS, VOICE_SAMPLE_RATE } from "@ownbot/contracts";
import { ApiError } from "../../api/client";
import workletUrl from "./capture.worklet.js?url";

export function openAudio(): AudioContext {
  const audio = new AudioContext();
  // Start from the user's click while its transient activation is available.
  void audio.resume().catch(() => {});
  return audio;
}

export function rms(samples: Float32Array): number {
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.sqrt(sum / samples.length);
}

export async function openMicrophone(audio: AudioContext, signal: AbortSignal, onSamples: (samples: Float32Array) => void, onLost: () => void) {
  if (!globalThis.isSecureContext) throw new Error("Open OwnBot over HTTPS to use the microphone.");
  if (!navigator.mediaDevices?.getUserMedia || !audio.audioWorklet) throw new Error("This browser does not support voice recording.");
  await audio.audioWorklet.addModule(workletUrl);
  signal.throwIfAborted();
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const tracks = stream.getAudioTracks();
  const stopTracks = () => tracks.forEach((track) => track.stop());
  if (signal.aborted) {
    stopTracks();
    signal.throwIfAborted();
  }
  try {
    if (tracks.length === 0) throw new Error("Connect a microphone and try again.");
    const source = audio.createMediaStreamSource(stream);
    const capture = new AudioWorkletNode(audio, "ownbot-voice-capture");
    capture.port.onmessage = ({ data }: MessageEvent<Float32Array>) => onSamples(data);
    source.connect(capture);
    // The worklet produces silence. Connecting its output keeps capture processing in WebKit.
    capture.connect(audio.destination);
    const stop = () => {
      signal.removeEventListener("abort", stop);
      for (const track of tracks) track.removeEventListener("ended", onLost);
      stopTracks();
      capture.port.close();
      source.disconnect();
      capture.disconnect();
    };
    signal.addEventListener("abort", stop, { once: true });
    for (const track of tracks) track.addEventListener("ended", onLost);
    if (tracks.some((track) => track.readyState === "ended")) { stop(); throw new Error("The microphone disconnected."); }
    return { mute: (muted: boolean) => tracks.forEach((track) => { track.enabled = !muted; }) };
  } catch (error) {
    stopTracks();
    throw error;
  }
}

export function microphoneError(error: unknown): string {
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError" || error.name === "SecurityError") return "Allow microphone access in your browser and try again.";
    if (error.name === "NotFoundError" || error.name === "OverconstrainedError") return "Connect a microphone and try again.";
    return "Could not open the microphone. Check your browser or device settings.";
  }
  return error instanceof Error && [
    "Open OwnBot over HTTPS to use the microphone.", "This browser does not support voice recording.",
    "Connect a microphone and try again.", "The microphone disconnected.", "A voice call is already open in another tab.",
    "End the call before dictating a message.",
  ].includes(error.message) ? error.message : "Could not start voice. Check audio and try again.";
}

export function speechError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 429) return "Too many speech requests. Wait a moment and try again.";
    if (error.status === 409) return "Voice is off. Ask a host administrator to check Voice settings.";
  }
  if (error instanceof TypeError) return "The connection to OwnBot was lost. Reconnect and try again.";
  if (error instanceof Error && error.message === "Audio playback is blocked. Reopen voice to try again.") return error.message;
  return "Could not reach the speech server. Check Voice settings and try again.";
}

export function wavRecording(chunks: readonly Float32Array[], sampleRate: number): Blob {
  const inputLength = chunks.reduce((length, chunk) => length + chunk.length, 0);
  const input = new Float32Array(inputLength);
  let offset = 0;
  for (const chunk of chunks) { input.set(chunk, offset); offset += chunk.length; }
  const step = sampleRate / VOICE_SAMPLE_RATE;
  const count = Math.min(Math.floor(input.length / step), VOICE_MAX_RECORDING_MS * VOICE_SAMPLE_RATE / 1000);
  const bytes = new ArrayBuffer(44 + count * 2);
  const view = new DataView(bytes);
  view.setUint32(0, 0x52494646); // RIFF
  view.setUint32(4, bytes.byteLength - 8, true);
  view.setUint32(8, 0x57415645); // WAVE
  view.setUint32(12, 0x666d7420); // fmt
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, VOICE_SAMPLE_RATE, true);
  view.setUint32(28, 2 * VOICE_SAMPLE_RATE, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(36, 0x64617461); // data
  view.setUint32(40, count * 2, true);
  for (let i = 0; i < count; i++) {
    const from = Math.floor(i * step);
    const to = Math.max(from + 1, Math.floor((i + 1) * step));
    let sum = 0;
    for (let j = from; j < to; j++) sum += input[j] ?? 0;
    const sample = Math.max(-1, Math.min(1, sum / (to - from)));
    view.setInt16(44 + i * 2, sample * (sample < 0 ? 32768 : 32767), true);
  }
  return new Blob([bytes], { type: "audio/wav" });
}

export function createOutput(audio: AudioContext) {
  const analyser = audio.createAnalyser();
  analyser.connect(audio.destination);
  const levels = new Float32Array(analyser.fftSize);
  return {
    level() { analyser.getFloatTimeDomainData(levels); return rms(levels); },
    async play(bytes: ArrayBuffer, signal: AbortSignal, started?: () => void) {
      signal.throwIfAborted();
      const buffer = await audio.decodeAudioData(bytes);
      signal.throwIfAborted();
      if (audio.state !== "running") throw new Error("Audio playback is blocked. Reopen voice to try again.");
      await new Promise<void>((resolve) => {
        const source = audio.createBufferSource();
        source.buffer = buffer;
        source.connect(analyser);
        const stop = () => { source.stop(); end(); };
        const end = () => {
          signal.removeEventListener("abort", stop);
          source.disconnect();
          resolve();
        };
        source.onended = end;
        signal.addEventListener("abort", stop, { once: true });
        source.start();
        started?.();
      });
    },
  };
}
