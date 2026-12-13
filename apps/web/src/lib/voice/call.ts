import { createCall, type VoiceCall } from "@ownbot/client-core";
import { speakVoice, transcribeVoice } from "../../api/voice";
import { createOutput, microphoneError, openAudio, openMicrophone, speechError } from "./audio";

const REPLY_DEADLINE_MS = 120_000;

async function holdCallLock(signal: AbortSignal) {
  if (!navigator.locks) throw new Error("This browser does not support voice recording.");
  await new Promise<void>((resolve, reject) => {
    void navigator.locks.request("ownbot-voice-call", { ifAvailable: true }, (lock) => {
      signal.throwIfAborted();
      if (!lock) throw new Error("A voice call is already open in another tab.");
      return new Promise<void>((release) => {
        signal.addEventListener("abort", () => release(), { once: true });
        resolve();
      });
    }).catch(reject);
  });
}

const browserVoice = {
  openAudio, openMicrophone, createOutput, holdCallLock, speakVoice, transcribeVoice,
  secure: () => globalThis.isSecureContext,
  now: () => performance.now(),
  deadline(callback: () => void) {
    const id = setTimeout(callback, REPLY_DEADLINE_MS);
    return () => clearTimeout(id);
  },
};

export function createVoiceCall(options: Parameters<typeof createCall>[0], platform = browserVoice): VoiceCall {
  return createCall<AudioContext>(options, {
    ...platform, microphoneError, speechError,
    check() { if (!platform.secure()) throw new Error("Open OwnBot over HTTPS to use the microphone."); },
    transcribeVoice: (botId, threadId, recording, signal) => platform.transcribeVoice(botId, threadId, new Blob([recording], { type: "audio/wav" }), signal),
  });
}

export type BrowserCall = VoiceCall;
