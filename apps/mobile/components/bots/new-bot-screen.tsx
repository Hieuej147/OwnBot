import { uuid } from "expo";
import { useRouter } from "expo-router";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import { Text } from "../shared/text";
import { createBot } from "../../lib/bots/api";
import { botBody, botForm, formProblem, keepsKey, saveProblem, testedAgentForm, type AgentTest, type BotForm } from "../../lib/bots/form";
import { useBotProviders, useBotsChanged } from "../../lib/bots/queries";
import { saveWithStoredKey } from "../../lib/bots/save";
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
  const [passed, setPassed] = useState<AgentTest>();
  const form = { ...draft, provider: owner || (provider && providers?.includes(provider)) ? provider : null };
  const update = (change: Partial<BotForm>) => setDraft((current) => ({ ...current, ...change }));
  // A new external agent names itself from a passing test of the address and key in the form now.
  const remote = form.kind === "agui_remote";
  const agent = remote ? testedAgentForm(form, keyText, passed) : undefined;

  async function save() {
    const problem = remote ? agent ? undefined : "Test the connection first." : formProblem(form);
    setError(problem);
    if (problem || saving) return;
    setSaving(true);
    try {
      // The typed key stays in the form until the bot exists, so a failed create can be sent again.
      const { result: bot } = await saveWithStoredKey(request, blank, agent ?? form, keyText, uuid.v4().slice(0, 6), (ready) => {
        const { title, voice: _voice, ...body } = botBody(ready);
        return createBot(request, { ...body, ...(title ? { title } : {}), ...look, welcome: true });
      });
      void changed();
      router.replace({ pathname: "/bot/[botId]", params: { botId: bot.id } });
    } catch (cause) { setError(saveProblem(cause)); setSaving(false); }
  }

  return <SafeArea className="flex-1 bg-background">
    <ScreenHeader title="New bot" back={() => router.back()} />
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerClassName="gap-4 px-5 pb-6">
      {!remote && <GeneralFields form={form} disabled={saving} update={update} />}
      <RuntimeFields form={form} disabled={saving} update={update} creating locked={false} keyText={keyText} setKeyText={setKeyText} keySaved={keepsKey(blank, form)}
        onPassed={setPassed} />
      {remote && (agent ? <View accessibilityLabel="Agent identity" testID="agent-identity" className="gap-1 rounded-lg border border-border p-3">
        <Text className="font-medium text-foreground">{agent.name}</Text>
        {!!agent.description && <Text className="text-muted-foreground">{agent.description}</Text>}
        {!passed?.identity?.name && <Text className="text-sm text-muted-foreground">The agent did not report a name. You can rename it later in the bot settings.</Text>}
      </View> : <Text className="text-sm text-muted-foreground">Test the connection to read the agent&apos;s name.</Text>)}
      <InstructionFields form={form} disabled={saving} update={update} lines={6} />
      <Disclosure label="Look"><LookEditor look={look} name={agent?.name ?? form.name} disabled={saving} onChange={setLook} /></Disclosure>
      {!remote && <Disclosure label="Advanced"><BehaviorFields form={form} disabled={saving} update={update} /></Disclosure>}
      {error && <Text accessibilityRole="alert" testID="bot-error" className="text-destructive">{error}</Text>}
      <Button label={saving ? "Creating…" : "Create bot"} testID="create-bot" disabled={saving} onPress={() => { void save(); }} />
    </ScrollView>
  </SafeArea>;
}
