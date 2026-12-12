import { useEffect, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { VoiceSettingsBodySchema, type VoiceSettingsBody } from "@ownbot/contracts";
import { usePageSidebar } from "../../app/use-page-sidebar";
import PageShell from "../../components/layout/page-shell";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { createOutput, openAudio } from "../../lib/voice/audio";
import { loadVoiceSettings, removeVoiceSettings, saveVoiceSettings, testVoiceSettings, voiceStatusKey } from "../../lib/voice/queries";

const settingsKey = ["voice", "settings"] as const;
const defaults = {
  endpoint: "https://api.openai.com/v1", transcriptionModel: "whisper-1",
  speechModel: "tts-1", voice: "alloy", language: null,
};

function VoiceForm({ saved }: { saved: Awaited<ReturnType<typeof loadVoiceSettings>> }) {
  const client = useQueryClient();
  const initial = saved ?? defaults;
  const [pending, setPending] = useState<"save" | "test" | "remove" | null>(null);
  const [status, setStatus] = useState<{ text: string; error?: boolean } | null>(null);
  const playback = useRef<AbortController>(null);
  const form = useRef<HTMLFormElement>(null);

  useEffect(() => () => playback.current?.abort(), []);

  function readConfig(): VoiceSettingsBody | undefined {
    if (!form.current?.reportValidity()) return;
    const data = new FormData(form.current);
    const key = String(data.get("key") ?? "").trim();
    const parsed = VoiceSettingsBodySchema.safeParse({
      endpoint: data.get("endpoint"), transcriptionModel: data.get("transcriptionModel"),
      speechModel: data.get("speechModel"), voice: data.get("voice"),
      language: String(data.get("language") ?? "").trim().toLowerCase() || null,
      ...(key ? { key } : data.has("clearKey") ? { key: null } : {}),
    });
    if (parsed.success) return parsed.data;
    setStatus({ text: "Check the address, models, voice and optional language code.", error: true });
  }

  function refresh(config: Awaited<ReturnType<typeof loadVoiceSettings>>) {
    client.setQueryData(settingsKey, config);
    client.setQueryData(voiceStatusKey, { enabled: config !== null });
    const key = form.current?.elements.namedItem("key");
    const clear = form.current?.elements.namedItem("clearKey");
    if (key instanceof HTMLInputElement) key.value = "";
    if (clear instanceof HTMLInputElement) clear.checked = false;
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    const value = readConfig();
    if (!value || pending) return;
    setPending("save");
    try {
      refresh(await saveVoiceSettings(value));
      setStatus({ text: "Voice is on." });
    } catch { setStatus({ text: "Could not save Voice settings. Check the address and encryption key setup.", error: true }); }
    finally { setPending(null); }
  }

  async function remove() {
    setPending("remove");
    try {
      await removeVoiceSettings();
      refresh(null);
      setStatus({ text: "Voice is off." });
    } catch { setStatus({ text: "Could not remove Voice settings. Try again.", error: true }); }
    finally { setPending(null); }
  }

  async function test() {
    if (pending === "test") { playback.current?.abort(); return; }
    const value = readConfig();
    if (!value || pending) return;
    const controller = new AbortController();
    playback.current = controller;
    setPending("test");
    setStatus({ text: "Preparing the sample…" });
    let audio: AudioContext | undefined;
    try {
      audio = openAudio();
      const output = createOutput(audio);
      await output.play(await testVoiceSettings(value, controller.signal), controller.signal,
        () => setStatus({ text: "Playing sample…" }));
      setStatus({ text: controller.signal.aborted ? "Sample stopped." : "Sample played." });
    } catch {
      setStatus(controller.signal.aborted ? { text: "Sample stopped." }
        : { text: "Could not play the sample. Check the address, API key and speech model.", error: true });
    } finally {
      if (audio) void audio.close().catch(() => {});
      setPending(null);
      playback.current = null;
    }
  }

  return <form ref={form} onSubmit={(event) => void save(event)} className="grid max-w-2xl gap-5">
    <p className="text-sm text-muted-foreground">OwnBot sends microphone recordings and text for playback to the address below. Saving turns on voice for this host.</p>
    <fieldset disabled={pending !== null} className="grid gap-3">
      <label className="grid gap-1.5 text-sm">Speech server address
        <Input name="endpoint" type="url" required maxLength={2048} defaultValue={initial.endpoint} />
      </label>
      <label className="grid gap-1.5 text-sm">API key (optional)
        <Input name="key" type="password" autoComplete="new-password" maxLength={4096}
          placeholder={saved?.hasKey ? "Key saved" : "Enter a key if required"} />
      </label>
      {saved?.hasKey && <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="clearKey" /> Clear saved key</label>}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1.5 text-sm">Transcription model
          <Input name="transcriptionModel" required maxLength={100} defaultValue={initial.transcriptionModel} />
        </label>
        <label className="grid gap-1.5 text-sm">Speech model
          <Input name="speechModel" required maxLength={100} defaultValue={initial.speechModel} />
        </label>
        <label className="grid gap-1.5 text-sm">Default voice
          <Input name="voice" required maxLength={100} defaultValue={initial.voice} />
        </label>
        <label className="grid gap-1.5 text-sm">Transcription language
          <Input name="language" pattern="[a-zA-Z]{2,3}" maxLength={3} placeholder="Automatic"
            defaultValue={initial.language ?? ""} aria-describedby="voice-language-help" />
        </label>
      </div>
      <p id="voice-language-help" className="text-xs text-muted-foreground">Leave blank for automatic detection, or enter a language code such as en or vi.</p>
    </fieldset>
    <div className="flex flex-wrap gap-2">
      <Button type="submit" disabled={pending !== null}>Save</Button>
      <Button type="button" variant="outline" disabled={pending !== null && pending !== "test"} onClick={() => void test()}>{pending === "test" ? "Stop sample" : "Test"}</Button>
      {saved && <Button type="button" variant="ghost" disabled={pending !== null} onClick={() => void remove()}>Remove</Button>}
    </div>
    {status && <p role={status.error ? "alert" : "status"} className="text-sm">{status.text}</p>}
  </form>;
}

export default function VoiceSettingsPage() {
  const { openSidebar } = usePageSidebar();
  const settings = useQuery({ queryKey: settingsKey, queryFn: loadVoiceSettings, retry: false });
  return <PageShell title="Voice" onOpenSidebar={openSidebar}>
    {settings.isPending ? <p role="status">Loading voice settings…</p> : settings.isError
      ? <div className="grid justify-items-start gap-2"><p role="alert">Could not load Voice settings.</p><Button onClick={() => void settings.refetch()}>Try again</Button></div>
      : <VoiceForm saved={settings.data} />}
  </PageShell>;
}
