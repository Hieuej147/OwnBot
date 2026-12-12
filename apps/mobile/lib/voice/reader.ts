import { createPlayback, speakableText, speechChunks, splitSpeech, type VoiceAudio, type VoiceOutput } from "@ownbot/client-core";
import { VOICE_MAX_TEXT } from "@ownbot/contracts";

export type ReaderState = { messageId?: string | undefined; error?: string | undefined };

/** Reads one message aloud at a time. */
export function createReader(platform: {
  openAudio(onTaken: () => void): VoiceAudio; createOutput(): VoiceOutput; speak(text: string, signal: AbortSignal): Promise<ArrayBuffer>; speechError(error: unknown): string;
}) {
  let state: ReaderState = {};
  let active: { audio: VoiceAudio; playback: ReturnType<typeof createPlayback> } | undefined;
  const listeners = new Set<() => void>();
  const update = (next: ReaderState) => { state = next; listeners.forEach((listener) => listener()); };
  function stop(error?: string) {
    const ended = active;
    active = undefined;
    ended?.playback.stop();
    void ended?.audio.close().catch(() => undefined);
    if (state.messageId || error) update({ error });
  }
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    snapshot: () => state,
    read(messageId: string, text: string) {
      stop();
      const sentences = splitSpeech(text, true).sentences.flatMap((sentence) => speechChunks(speakableText(sentence), VOICE_MAX_TEXT));
      if (!sentences.length) return;
      const output = platform.createOutput();
      const session = { audio: platform.openAudio(() => stop()), playback: createPlayback({
        render: platform.speak, play: output.play, onStart() {},
        onIdle: () => { if (active === session) stop(); },
        onError: (error) => { if (active === session) stop(platform.speechError(error)); },
      }) };
      active = session;
      update({ messageId });
      session.playback.push(sentences);
    },
    stop: () => stop(),
  };
}
export type Reader = ReturnType<typeof createReader>;
