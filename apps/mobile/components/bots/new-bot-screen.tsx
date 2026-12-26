import { uuid } from "expo";
import { useRouter } from "expo-router";
import { useState } from "react";
import { ScrollView, Text } from "react-native";
import { createBot } from "../../lib/bots/api";
import { botBody, botForm, formProblem, keepsKey, saveProblem, type BotForm } from "../../lib/bots/form";
import { useBotProviders, useBotsChanged } from "../../lib/bots/queries";
import { withStoredKey } from "../../lib/bots/save";
import { useSession } from "../../lib/session/session";
import { useAuth } from "../../lib/session/session-root";
import { useRole } from "../../lib/settings/queries";
import { Disclosure } from "../content/primitives";
import { ScreenHeader } from "../inbox/screen-header";
import { Button } from "../shared/button";
import { SafeArea } from "../shared/safe-area";
import { BehaviorFields, GeneralFields, InstructionFields, RuntimeFields } from "./bot-fields";
import { LookEditor, randomLook } from "./look-editor";

export function NewBotScreen() {
  return useAuth().state.status === "signed-in" ? <NewBot /> : null;
}

function NewBot() {
  const router = useRouter();
  const owner = useRole() === "owner";
  const { request } = useSession();
  const changed = useBotsChanged();
  const [blank] = useState(() => botForm());
  const [draft, setDraft] = useState(blank);
  const [look, setLook] = useState(randomLook);
  const [keyText, setKeyText] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  // A new bot starts on the first ready provider.
  const providers = useBotProviders(draft.kind === "cli").data;
  const provider = draft.provider ?? providers?.[0] ?? null;
  const form = { ...draft, provider: owner || (provider && providers?.includes(provider)) ? provider : null };
  const update = (change: Partial<BotForm>) => setDraft((current) => ({ ...current, ...change }));

  async function save() {
    const problem = formProblem(form);
    setError(problem);
    if (problem || saving) return;
    setSaving(true);
    try {
      const ready = await withStoredKey(request, blank, form, keyText, uuid.v4().slice(0, 6));
      setDraft(ready);
      setKeyText("");
      const { title, voice: _voice, ...body } = botBody(ready);
      if (ready.kind === "agui_remote") body.instructions = "";
      const bot = await createBot(request, { ...body, ...(title ? { title } : {}), ...look, welcome: true });
      void changed();
      router.replace({ pathname: "/bot/[botId]", params: { botId: bot.id } });
    } catch (cause) { setError(saveProblem(cause)); setSaving(false); }
  }

  return <SafeArea className="flex-1 bg-background">
    <ScreenHeader title="New bot" back={() => router.back()} />
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerClassName="gap-4 px-5 pb-6">
      <GeneralFields form={form} disabled={saving} update={update} />
      <RuntimeFields form={form} disabled={saving} update={update} creating locked={false} keyText={keyText} setKeyText={setKeyText} keySaved={keepsKey(blank, form)}
        onIdentity={(identity, address) => setDraft((current) => current.kind === "agui_remote" && current.endpointUrl.trim() === address
          ? { ...current, name: current.name || identity.name || "", description: current.description || identity.description || "" }
          : current)} />
      <InstructionFields form={form} disabled={saving} update={update} lines={6} />
      <Disclosure label="Look"><LookEditor look={look} name={form.name} disabled={saving} onChange={setLook} /></Disclosure>
      <Disclosure label="Advanced"><BehaviorFields form={form} disabled={saving} update={update} /></Disclosure>
      {error && <Text accessibilityRole="alert" testID="bot-error" className="text-destructive">{error}</Text>}
      <Button label={saving ? "Creating…" : "Create bot"} testID="create-bot" disabled={saving} onPress={() => { void save(); }} />
    </ScrollView>
  </SafeArea>;
}
