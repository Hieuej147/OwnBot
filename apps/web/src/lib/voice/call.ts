import { initialCallState, isPlaybackEcho, isSpeechInterruption, reduceCall, speakableText, speechChunks, splitSpeech, spokenNotice,
  type CallEvent } from "@ownbot/client-core";
import { VOICE_MAX_RECORDING_MS, VOICE_MAX_TEXT } from "@ownbot/contracts";
import { speakVoice, transcribeVoice } from "../../api/voice";
import { createOutput, microphoneError, openAudio, openMicrophone, rms, speechError, wavRecording } from "./audio";
import { createPlayback } from "./playback";

const VOICE_THRESHOLD = 0.016;
const LISTENING_CONFIRM_MS = 150;
const END_SILENCE_MS = 820;
const PRE_ROLL_MS = 320;
const REPLY_DEADLINE_MS = 120_000;
const ECHO_REFERENCE_CHARS = 1000;
const ECHO_TAIL_MS = 2_200;

interface ReplyUpdate {
  messages: { id: string; text: string; complete: boolean; visual: boolean }[];
  finished: boolean;
}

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

export function createVoiceCall(options: {
  botId: string;
  threadId: () => string | undefined;
  send(text: string, signal: AbortSignal): Promise<void>;
  onClosed(): void;
}, platform = browserVoice) {
  let state = initialCallState;
  const listeners = new Set<() => void>();
  const lifetime = new AbortController();
  let audio: AudioContext | undefined;
  let microphone: Awaited<ReturnType<typeof openMicrophone>> | undefined;
  let output: ReturnType<typeof createOutput> | undefined;
  let recording: Float32Array[] = [];
  let preRoll: Float32Array[] = [];
  let utterance: AbortController | undefined;
  let voiceMs = 0;
  let silenceMs = 0;
  let recordingMs = 0;
  let microphoneLevel = 0;
  let spokenRecently = "";
  let playbackAt = -Infinity;
  let echoCandidate = false;
  let replyFinished = false;
  /** Sentences left when speech paused the reply, kept until that speech proves to be a new turn. */
  let paused: string[] | undefined;
  let cancelDeadline: (() => void) | undefined;
  const offsets = new Map<string, { length: number; visual: boolean }>();
  let feed: ReturnType<typeof createPlayback> | undefined;

  function dispatch(event: CallEvent) {
    const next = reduceCall(state, event);
    if (next === state) return;
    state = next;
    listeners.forEach((listener) => listener());
    if (state.phase === "ended") close();
  }

  function close() {
    lifetime.abort();
    utterance?.abort();
    feed?.stop();
    cancelDeadline?.();
    resetRecording();
    if (audio) void audio.close().catch(() => {});
    options.onClosed();
  }

  function resetRecording() {
    preRoll = [];
    recording = [];
    voiceMs = silenceMs = recordingMs = microphoneLevel = 0;
    echoCandidate = false;
  }

  function startDeadline() {
    cancelDeadline?.();
    cancelDeadline = platform.deadline(() => failure("The reply is taking longer than expected. You can open the chat to follow it."));
  }

  function failure(message: string, fatal = false) {
    cancelDeadline?.();
    utterance?.abort();
    feed?.stop();
    feed = undefined;
    paused = undefined;
    resetRecording();
    dispatch({ type: "failure", message, fatal });
  }

  function finishReply() {
    if (!replyFinished || feed?.busy || state.phase === "waiting") return;
    cancelDeadline?.();
    dispatch({ type: "played" });
  }

  function newFeed() {
    feed?.stop();
    return createPlayback({
      render: (text, signal) => platform.speakVoice(options.botId, options.threadId(), text, signal),
      play: (bytes, signal, started) => output!.play(bytes, signal, started),
      onStart(text) {
        if (platform.now() - playbackAt > ECHO_TAIL_MS) spokenRecently = "";
        playbackAt = platform.now();
        spokenRecently = (spokenRecently + " " + text).slice(-ECHO_REFERENCE_CHARS);
        dispatch({ type: "speak", text });
      },
      onIdle() { playbackAt = platform.now(); finishReply(); },
      onError: (error) => failure(speechError(error)),
    });
  }

  function resume() {
    const texts = paused;
    paused = undefined;
    dispatch({ type: "empty", resume: texts !== undefined });
    if (!texts) return;
    feed = newFeed();
    feed.push(texts);
    if (!replyFinished) startDeadline();
    finishReply();
  }

  async function transcribe(chunks: Float32Array[], sampleRate: number, echoReference: string) {
    dispatch({ type: "recorded" });
    const controller = new AbortController();
    utterance = controller;
    let text: string;
    try {
      text = await platform.transcribeVoice(options.botId, options.threadId(), wavRecording(chunks, sampleRate), controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) failure(speechError(error));
      return;
    }
    if (controller.signal.aborted) return;
    if (!/[\p{L}\p{N}]/u.test(text) || isPlaybackEcho(text, echoReference)) {
      resume();
      return;
    }
    paused = undefined;
    offsets.clear();
    replyFinished = false;
    feed = newFeed();
    dispatch({ type: "sent", text });
    startDeadline();
    try {
      await options.send(text, controller.signal);
    } catch {
      if (!controller.signal.aborted) failure("Could not send the voice message. Check the chat before trying again.");
    }
  }

  function onSamples(samples: Float32Array) {
    if (!audio || state.muted || !["listening", "speaking", "thinking"].includes(state.phase)) return;
    const ms = samples.length * 1000 / audio.sampleRate;
    microphoneLevel = rms(samples);
    const playbackLevel = output?.level() ?? 0;
    const talking = microphoneLevel >= (state.phase === "speaking" ? Math.max(0.026, playbackLevel * 0.65) : VOICE_THRESHOLD);
    voiceMs = talking ? voiceMs + ms : 0;
    if (recording.length === 0) {
      preRoll.push(samples);
      while (preRoll.length > Math.ceil(PRE_ROLL_MS / ms)) preRoll.shift();
      if (state.phase === "speaking" || state.phase === "thinking") {
        if (!isSpeechInterruption(microphoneLevel, playbackLevel, voiceMs)) return;
        if (state.phase === "speaking") playbackAt = platform.now();
        cancelDeadline?.();
        paused = feed?.stop() ?? [];
        feed = undefined;
        dispatch({ type: "interrupt" });
      }
      if (voiceMs < LISTENING_CONFIRM_MS) return;
      echoCandidate = platform.now() - playbackAt < ECHO_TAIL_MS;
      recording = preRoll;
      preRoll = [];
      recordingMs = recording.length * ms;
      return;
    }
    recording.push(samples);
    recordingMs += ms;
    silenceMs = talking ? 0 : silenceMs + ms;
    if (silenceMs >= END_SILENCE_MS || recordingMs >= VOICE_MAX_RECORDING_MS) {
      const chunks = recording;
      const echoReference = echoCandidate ? spokenRecently : "";
      resetRecording();
      void transcribe(chunks, audio.sampleRate, echoReference);
    }
  }

  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    snapshot: () => state,
    level: () => state.muted || state.phase === "waiting" ? 0
      : state.phase === "speaking" ? Math.max(microphoneLevel, output?.level() ?? 0) : microphoneLevel,
    async start() {
      try {
        if (!platform.secure()) throw new Error("Open OwnBot over HTTPS to use the microphone.");
        audio = platform.openAudio();
        output = platform.createOutput(audio);
        await platform.holdCallLock(lifetime.signal);
        microphone = await platform.openMicrophone(audio, lifetime.signal, onSamples, () => failure("The microphone disconnected.", true));
        lifetime.signal.throwIfAborted();
        microphone.mute(state.muted);
        dispatch({ type: "ready" });
      } catch (error) {
        if (!lifetime.signal.aborted) failure(microphoneError(error), true);
      }
    },
    reply(update: ReplyUpdate) {
      if (state.phase !== "thinking" && state.phase !== "speaking") return;
      replyFinished = update.finished;
      const sentences: string[] = [];
      for (const { id, text, complete, visual } of update.messages) {
        const offset = offsets.get(id) ?? { length: 0, visual: false };
        const newText = text.slice(offset.length);
        const { sentences: added, rest } = splitSpeech(newText, complete);
        if (added.length) sentences.push(...added);
        if (visual && !offset.visual) sentences.push(spokenNotice("visual", text || state.heard));
        offsets.set(id, { length: text.length - rest.length, visual: visual || offset.visual });
      }
      if (sentences.length) {
        feed ??= newFeed();
        feed.push(sentences.flatMap((sentence) => speechChunks(speakableText(sentence), VOICE_MAX_TEXT)));
        if (!replyFinished) startDeadline();
      }
      finishReply();
    },
    wait(messages: ReplyUpdate["messages"]) {
      if (state.phase === "waiting" || state.phase === "ended") return;
      cancelDeadline?.();
      utterance?.abort();
      paused = undefined;
      resetRecording();
      microphone?.mute(true);
      for (const { id, text, visual } of messages) offsets.set(id, { length: text.length, visual });
      feed = newFeed();
      dispatch({ type: "wait" });
      feed.push([spokenNotice("approval", state.heard)]);
    },
    answered() {
      if (state.phase !== "waiting") return;
      feed?.stop();
      feed = undefined;
      replyFinished = false;
      dispatch({ type: "answered" });
      microphone?.mute(state.muted);
      startDeadline();
    },
    mute() {
      if (state.phase === "transcribing") utterance?.abort();
      dispatch({ type: "mute" });
      microphone?.mute(state.muted || state.phase === "waiting");
      resetRecording();
      if (paused) resume();
    },
    captions: () => dispatch({ type: "captions" }),
    end: () => dispatch({ type: "end" }),
    failure,
  };
}

export type BrowserCall = ReturnType<typeof createVoiceCall>;
