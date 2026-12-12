import { useEffect, useSyncExternalStore } from "react";
import { useAui } from "@assistant-ui/react";
import { IconMicrophone, IconPlayerStop } from "@tabler/icons-react";
import type { ChatVoice } from "../../lib/voice/chat-voice";
import { Button } from "../ui/button";

export default function DictationControl({ voice, disabled }: { voice: ChatVoice; disabled: boolean }) {
  const aui = useAui();
  const { mode, level, elapsed, error } = useSyncExternalStore(voice.subscribe, voice.snapshot);
  const active = mode !== "idle";
  useEffect(() => {
    if (!active) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      voice.cancelDictation();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [active, voice]);

  return <>
    {active && <div className="absolute inset-x-2 bottom-full mb-2 flex items-center gap-3 rounded-lg border border-border bg-popover px-3 py-2 text-xs shadow-sm">
      <span role="status">{mode === "transcribing" ? "Transcribing…" : mode === "opening" ? "Opening microphone…" : "Recording"}</span>
      {mode === "recording" && <>
        <meter aria-label="Microphone level" className="h-2 w-14" min={0} max={1} value={Math.min(1, level * 6)} />
        <span className="ml-auto tabular-nums">{Math.floor(elapsed / 1000)}s</span>
      </>}
      <Button type="button" variant="ghost" size="sm" onClick={voice.cancelDictation}>Cancel</Button>
    </div>}
    {error && <p role="alert" className="absolute inset-x-2 bottom-full mb-2 rounded-lg border border-border bg-popover px-3 py-2 text-xs shadow-sm">{error}</p>}
    <Button type="button" variant={active ? "outline" : "ghost"} size="icon"
      disabled={disabled || mode === "transcribing"} aria-label={active ? "Stop recording" : "Dictate message"}
      onClick={() => active ? aui.composer().stopDictation() : aui.composer().startDictation()}>
      {active ? <IconPlayerStop /> : <IconMicrophone />}
    </Button>
  </>;
}
