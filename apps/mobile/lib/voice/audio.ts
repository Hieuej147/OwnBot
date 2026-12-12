import type { VoiceAudio, VoiceOutput } from "@ownbot/client-core";
import { VOICE_SAMPLE_RATE } from "@ownbot/contracts";
import { uuid } from "expo";
import { AudioModule, createAudioPlayer, requestRecordingPermissionsAsync, setAudioModeAsync } from "expo-audio";
import { Directory, File } from "expo-file-system";
import { Alert } from "react-native";
import { savedRoot } from "../saved/files";

/** The room still carries the reply for a moment after the speaker stops. */
const ECHO_MS = 400;

export interface PhoneAudio extends VoiceAudio { sampleRate: number }

let owner: (() => void) | undefined;

/** Asks before anything opens. Android hides the app behind its permission question, which ends foreground work. */
export async function allowMicrophone() {
  const { granted } = await requestRecordingPermissionsAsync();
  if (!granted) Alert.alert("Microphone is off", "Allow OwnBot to use the microphone in the phone's settings, then try again.");
  return granted;
}

/** One thing uses the sound at a time: a call, dictation or reading aloud. `onTaken` ends the one that had it. */
export function openAudio(onTaken: () => void): PhoneAudio {
  const previous = owner;
  owner = onTaken;
  previous?.();
  void setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true, interruptionMode: "doNotMix", shouldPlayInBackground: false }).catch(() => undefined);
  return {
    sampleRate: VOICE_SAMPLE_RATE,
    // Gives the speaker back to other apps and leaves the phone call route on iOS.
    async close() {
      if (owner !== onTaken) return;
      owner = undefined;
      await setAudioModeAsync({ allowsRecording: false, interruptionMode: "mixWithOthers" });
    },
  };
}

export async function openMicrophone(audio: PhoneAudio, signal: AbortSignal, onSamples: (samples: Float32Array) => void, onLost: () => void) {
  const stream = new AudioModule.AudioStream({ sampleRate: VOICE_SAMPLE_RATE, channels: 1, encoding: "float32" });
  let muted = false;
  const buffers = stream.addListener("audioStreamBuffer", (buffer) => {
    if (signal.aborted || muted) return;
    audio.sampleRate = buffer.sampleRate;
    onSamples(new Float32Array(buffer.data));
  });
  const stop = () => {
    signal.removeEventListener("abort", stop);
    buffers.remove();
    stream.stop();
    stream.release();
  };
  signal.addEventListener("abort", stop, { once: true });
  try { await stream.start(); } catch (error) { if (!signal.aborted) stop(); throw error; }
  signal.throwIfAborted();
  return {
    /** A muted microphone is closed, so the phone shows that nothing listens. */
    mute(next: boolean) {
      if (next === muted || signal.aborted) return;
      muted = next;
      if (muted) stream.stop();
      else void stream.start().catch(() => { if (!signal.aborted) onLost(); });
    },
  };
}

export const microphoneError = () => "Could not open the microphone. Close other apps that use it and try again.";

export function createOutput(): VoiceOutput {
  let playing = false;
  let endedAt = -Infinity;
  return {
    // The phone does not tell the microphone's sound from its own speaker, so a reply is stopped with a button.
    level: () => playing || Date.now() - endedAt < ECHO_MS ? 1 : 0,
    async play(bytes, signal, started) {
      signal.throwIfAborted();
      const folder = new Directory(savedRoot(), "voice");
      folder.create({ idempotent: true, intermediates: true });
      const riff = bytes.byteLength > 4 && new DataView(bytes).getUint32(0) === 0x52494646;
      const file = new File(folder, `${uuid.v4()}.${riff ? "wav" : "mp3"}`);
      file.create();
      try {
        await file.write(new Uint8Array(bytes));
        signal.throwIfAborted();
        const player = createAudioPlayer({ uri: file.uri }, { updateInterval: 100 });
        playing = true;
        try {
          await new Promise<void>((resolve, reject) => {
            let began = false;
            const status = player.addListener("playbackStatusUpdate", (next) => {
              if (next.playing && !began) { began = true; started?.(); }
              if (next.error) { status.remove(); reject(new Error("Could not play the reply.")); }
              if (next.didJustFinish) { status.remove(); resolve(); }
            });
            signal.addEventListener("abort", () => { status.remove(); player.pause(); resolve(); }, { once: true });
            player.play();
          });
        } finally { playing = false; endedAt = Date.now(); player.remove(); }
      } finally { if (file.exists) file.delete(); }
    },
  };
}
