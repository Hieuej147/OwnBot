import type { BotOverview } from "@ownbot/contracts";
import { uuid } from "expo";
import { useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import { Text } from "../shared/text";
import { updateBot } from "../../lib/bots/api";
import { botForm, botPatch, formProblem, keepsKey, saveProblem, type BotForm } from "../../lib/bots/form";
import { lookOf, useBotsChanged, useMember } from "../../lib/bots/queries";
import { saveWithStoredKey } from "../../lib/bots/save";
import { useSession } from "../../lib/session/session";
import { ScreenHeader } from "../inbox/screen-header";
import { Button } from "../shared/button";
import { useLeave } from "../shared/use-leave";
import { BehaviorFields, GeneralFields, InstructionFields, RuntimeFields } from "./bot-fields";
import { BotScreen } from "./bot-screen";
import { botSections, type BotSection } from "./bot-settings-screen";
import { LookEditor } from "./look-editor";

export function BotSectionScreen() {
  const { section } = useLocalSearchParams<{ section: string }>();
  const known = Object.hasOwn(botSections, section) ? section as BotSection : "general";
  return <BotScreen title={botSections[known].label}>{(bot) =>
    <Section bot={bot} section={bot.runtime.kind === "agui_remote" && known === "instructions" ? "general" : known} />
  }</BotScreen>;
}

function Section({ bot, section }: { bot: BotOverview; section: BotSection }) {
  const { request } = useSession();
  const member = useMember();
  const changed = useBotsChanged();
  // What the host held when the form opened or last saved. A refresh of the bot does not replace typed text.
  const [saved, setSaved] = useState(() => ({ form: botForm(bot), look: lookOf(bot) }));
  const [form, setForm] = useState(saved.form);
  const [look, setLook] = useState(saved.look);
  const [keyText, setKeyText] = useState("");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string }>();
  const newLook = JSON.stringify(look) !== JSON.stringify(saved.look);
  const unsaved = newLook || !!keyText || Object.keys(botPatch(saved.form, form)).length > 0;
  const leave = useLeave(unsaved && !saving);
  const update = (change: Partial<BotForm>) => { setMessage(undefined); setForm((current) => ({ ...current, ...change })); };
  const fields = { form, disabled: saving, update };

  async function save() {
    const problem = formProblem(form);
    setMessage(problem ? { error: true, text: problem } : undefined);
    if (problem || saving) return;
    setSaving(true);
    try {
      const { ready } = await saveWithStoredKey(request, saved.form, form, keyText, uuid.v4().slice(0, 6), async (next) => {
        const patch = { ...botPatch(saved.form, next), ...(newLook ? look : {}) };
        if (Object.keys(patch).length) await updateBot(request, bot.id, patch);
      });
      setForm(ready);
      setKeyText("");
      setSaved({ form: ready, look });
      setMessage({ error: false, text: "Saved." });
      void changed();
    } catch (cause) { setMessage({ error: true, text: saveProblem(cause) }); }
    finally { setSaving(false); }
  }

  return <View className="flex-1">
    <ScreenHeader title={botSections[section].label} back={leave} />
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerClassName="gap-4 px-5 pb-6">
      {section === "general" && <>
        <LookEditor look={look} name={form.name} disabled={saving} onChange={(next) => { setMessage(undefined); setLook(next); }} />
        <GeneralFields {...fields} />
      </>}
      {section === "instructions" && <InstructionFields {...fields} lines={16} />}
      {section === "runtime" && <>
        <RuntimeFields {...fields} creating={false} privateBot={bot.memberPrivate === true} locked={member && bot.workspaceOwned !== true} botId={bot.id} keyText={keyText} setKeyText={setKeyText}
          savedProvider={saved.form.provider} keySaved={keepsKey(saved.form, form)} />
        <BehaviorFields {...fields} />
      </>}
      {message && <Text accessibilityRole={message.error ? "alert" : undefined} accessibilityLiveRegion="polite"
        className={message.error ? "text-destructive" : "text-muted-foreground"}>{message.text}</Text>}
      <Button label={saving ? "Saving…" : "Save"} testID="bot-save" disabled={saving || !unsaved} onPress={() => { void save(); }} />
    </ScrollView>
  </View>;
}
