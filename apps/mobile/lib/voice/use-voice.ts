import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { foregroundRequest } from "../api/host";
import { useSession } from "../session/session";
import { speak, speechError, transcribe, readVoiceStatus } from "./api";
import { allowMicrophone, createOutput, microphoneError, openAudio, openMicrophone } from "./audio";
import { createDictation } from "./dictation";
import { createReader } from "./reader";

export function useVoiceStatus(poll = false) {
  const { request, foreground } = useSession();
  return useQuery({ queryKey: ["mobile", "voice-status"], enabled: !!foreground, staleTime: 30_000, retry: false, refetchInterval: poll ? 5_000 : false,
    queryFn: ({ signal }) => readVoiceStatus(request, signal) });
}

/** The phone's sound and the host's speech routes. Null in the background, where the microphone must stay closed. */
export function useVoicePlatform() {
  const { request, foreground } = useSession();
  return useMemo(() => {
    if (!foreground || foreground.aborted) return null;
    const scoped = foregroundRequest(request, foreground);
    return {
      openAudio, openMicrophone, createOutput, microphoneError, speechError,
      speakVoice: (botId: string, threadId: string | undefined, text: string, signal: AbortSignal) => speak(scoped, botId, threadId, text, signal),
      transcribeVoice: (botId: string, threadId: string | undefined, recording: ArrayBuffer, signal: AbortSignal) => transcribe(scoped, botId, threadId, recording, signal),
    };
  }, [foreground, request]);
}

export function useDictation(botId: string, threadId: string, onText: (text: string) => void) {
  const platform = useVoicePlatform();
  const latest = useRef(onText);
  latest.current = onText;
  const [wanted, setWanted] = useState(false);
  const dictation = useMemo(() => platform && createDictation({
    ...platform, transcribe: (recording, signal) => platform.transcribeVoice(botId, threadId, recording, signal),
  }, (text) => latest.current(text)), [botId, platform, threadId]);
  useEffect(() => () => dictation?.cancel(), [dictation]);
  // The permission question sends the app to the background, so recording starts once it is back.
  useEffect(() => { if (wanted && dictation) { setWanted(false); void dictation.start(); } }, [dictation, wanted]);
  const start = useCallback(() => { void allowMicrophone().then((granted) => { if (granted) setWanted(true); }); }, []);
  return useMemo(() => dictation && { ...dictation, start }, [dictation, start]);
}

export function useReader(botId: string, threadId: string) {
  const platform = useVoicePlatform();
  const reader = useMemo(() => platform && createReader({ ...platform, speak: (text, signal) => platform.speakVoice(botId, threadId, text, signal) }),
    [botId, platform, threadId]);
  useEffect(() => () => reader?.stop(), [reader]);
  return reader;
}
