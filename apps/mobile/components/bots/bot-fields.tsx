import { BOT_DESCRIPTION_MAX_LENGTH, BOT_INSTRUCTIONS_MAX_LENGTH, BOT_NAME_MAX_LENGTH, BOT_TITLE_MAX_LENGTH, BusyMessageModeSchema, CLI_APPROVAL_LIMIT,
  PROVIDER_NATIVE_APPROVALS, ProviderIdSchema, ThinkingLevelSchema, type ProviderId } from "@ownbot/contracts";
import { useState } from "react";
import { View } from "react-native";
import { Text } from "../shared/text";
import { testRemoteAgent } from "../../lib/bots/api";
import { agentProblem, botProviderOptions, type AgentTest, type BotForm } from "../../lib/bots/form";
import { useBotProviders, useMember, useModels, useOwnerModel, useRefreshModels } from "../../lib/bots/queries";
import { useSession } from "../../lib/session/session";
import { useRole } from "../../lib/settings/queries";
import { Button } from "../shared/button";
import { SelectField, TextField, ToggleField } from "../shared/form";

interface FieldsProps { form: BotForm; disabled: boolean; update: (change: Partial<BotForm>) => void }

export function GeneralFields({ form, disabled, update }: FieldsProps) {
  return <>
    <TextField label="Name" testID="bot-name" value={form.name} editable={!disabled} maxLength={BOT_NAME_MAX_LENGTH} onChangeText={(name) => update({ name })} />
    {form.kind === "agui_remote" && <TextField label="Title" value={form.title} editable={!disabled} maxLength={BOT_TITLE_MAX_LENGTH}
      note="The title appears on the bot profile." onChangeText={(title) => update({ title })} />}
    <TextField label="Description" testID="bot-description" lines={3} value={form.description} editable={!disabled} maxLength={BOT_DESCRIPTION_MAX_LENGTH}
      placeholder="What this bot is for" onChangeText={(description) => update({ description })} />
  </>;
}

export function InstructionFields({ form, disabled, update, lines }: FieldsProps & { lines: number }) {
  if (form.kind === "agui_remote") return null;
  return <TextField label="Instructions" testID="bot-instructions" lines={lines} value={form.instructions} editable={!disabled}
    maxLength={BOT_INSTRUCTIONS_MAX_LENGTH} onChangeText={(instructions) => update({ instructions })} />;
}

export function RuntimeFields({ form, disabled, update, creating, locked, privateBot = creating, savedProvider, botId, keyText, setKeyText, keySaved, onPassed }: FieldsProps & {
  creating: boolean;
  /** The runtime of a granted bot is controlled by its owner. */
  locked: boolean;
  privateBot?: boolean;
  savedProvider?: ProviderId | null;
  botId?: string; keyText: string; setKeyText: (value: string) => void; keySaved: boolean;
  onPassed?: ((test: AgentTest) => void) | undefined;
}) {
  const member = useMember();
  const owner = useRole() === "owner";
  const provider = form.kind === "cli" ? form.provider : null;
  const providers = useBotProviders(form.kind === "cli" && !locked);
  const models = useModels(provider);
  const ownerModel = useOwnerModel(provider, privateBot);
  const refresh = useRefreshModels();
  const remote = form.kind === "agui_remote";
  const offered = creating || !owner ? providers.data ?? [] : ProviderIdSchema.options;
  const listed = botProviderOptions(offered, owner ? provider : savedProvider ?? null, !owner && providers.data !== undefined);
  const selectedProvider = listed.some(({ value }) => value === provider) ? provider ?? "" : "";
  const displayedModel = ownerModel.model === undefined ? form.modelId : ownerModel.model;
  const model = models.data?.find((entry) => displayedModel ? entry.id === displayedModel : entry.isDefault);
  const efforts = models.data?.length && (ownerModel.model === undefined || model) ? model?.efforts ?? [] : ThinkingLevelSchema.options;
  // A catalog can stop listing a saved level. Keep showing it until the person changes it.
  const levels = form.thinkingLevel && !efforts.includes(form.thinkingLevel) ? [form.thinkingLevel, ...efforts] : efforts;

  function chooseModel(modelId: string) {
    const next = models.data?.find((entry) => modelId ? entry.id === modelId : entry.isDefault);
    update({ modelId, ...(form.thinkingLevel && !next?.efforts.includes(form.thinkingLevel) ? { thinkingLevel: "" as const } : {}) });
  }

  return <>
    {!locked && !member && <SelectField label="Runs on" testID="bot-runtime" value={form.kind} disabled={disabled} onChange={(kind) => update({ kind })}
      options={[{ value: "cli", label: "Provider CLI" }, { value: "agui_remote", label: "External AG-UI agent" }]} />}
    {remote ? !locked && !member && <RemoteFields form={form} disabled={disabled} update={update} botId={botId}
      keyText={keyText} setKeyText={setKeyText} keySaved={keySaved} onPassed={creating ? onPassed : undefined} /> : <>
      {!locked && <SelectField label="Provider" testID="bot-provider" value={selectedProvider} disabled={disabled || (creating && !providers.data?.length)}
        options={listed}
        error={(creating || !owner) && providers.isError ? "Could not load providers. Check your connection." : undefined}
        note={creating && providers.data?.length === 0
          ? "No provider is available."
          : form.provider && PROVIDER_NATIVE_APPROVALS[form.provider] !== "enforced" ? CLI_APPROVAL_LIMIT : undefined}
        onChange={(provider) => { if (provider && provider !== form.provider) update({ provider, modelId: "", thinkingLevel: "" }); }} />}
      {ownerModel.model !== undefined ? <Text className="text-muted-foreground">Model chosen by the host owner: {ownerModel.model === null ? "Provider default" : model?.name ?? ownerModel.model}</Text>
        : ownerModel.loading ? null : models.data?.length ? <SelectField label="Model" testID="bot-model" value={form.modelId} disabled={disabled} onChange={chooseModel}
        options={[{ value: "", label: "Provider default" },
          ...(form.modelId && !models.data.some(({ id }) => id === form.modelId) ? [{ value: form.modelId, label: form.modelId }] : []),
          ...models.data.map(({ id, name }) => ({ value: id, label: name }))]} />
        : <TextField label="Model" testID="bot-model" value={form.modelId} editable={!disabled} autoCapitalize="none" autoCorrect={false} maxLength={200}
          placeholder="Provider default" onChangeText={(modelId) => update({ modelId })}
          note={models.isFetching ? "Loading models…" : "Enter a model ID, or leave it empty to use the provider's default."} />}
      {owner && provider && <Button label="Refresh models" secondary disabled={disabled || refresh.isPending || models.isFetching}
        onPress={() => refresh.mutate(provider)} />}
      {refresh.isError && refresh.variables === provider &&
        <Text accessibilityRole="alert" className="text-destructive">Could not refresh models.</Text>}
      <SelectField label="Effort" testID="bot-effort" value={form.thinkingLevel} disabled={disabled || levels.length === 0}
        note={levels.length === 0 ? "This model does not support effort settings." : undefined}
        options={[{ value: "" as BotForm["thinkingLevel"], label: "Provider default" }, ...levels.map((level) => ({ value: level, label: level }))]}
        onChange={(thinkingLevel) => update({ thinkingLevel })} />
    </>}
  </>;
}

export function BehaviorFields({ form, disabled, update }: FieldsProps) {
  if (form.kind === "agui_remote") return null;
  return <>
    <ToggleField label="Show reasoning" value={form.showReasoning} disabled={disabled} onChange={(showReasoning) => update({ showReasoning })} />
    <ToggleField label="Tables, charts and forms" value={form.richUi === "auto"} disabled={disabled} onChange={(on) => update({ richUi: on ? "auto" : "off" })} />
    <ToggleField label="Remote files in pages" value={form.remoteFilesInPages} disabled={disabled}
      note="A page that loads remote files can send its contents to those sites." onChange={(remoteFilesInPages) => update({ remoteFilesInPages })} />
    <SelectField label="Messages while working" value={form.busyMessageMode} disabled={disabled}
      options={[{ value: "" as BotForm["busyMessageMode"], label: "Default (steer)" }, ...BusyMessageModeSchema.options.map((value) => ({ value,
        label: value === "steer" ? "Steer: read at the next step" : "Queue: wait for the next turn" }))]}
      onChange={(busyMessageMode) => update({ busyMessageMode })} />
  </>;
}

function RemoteFields({ form, disabled, update, botId, keyText, setKeyText, keySaved, onPassed }: FieldsProps & {
  botId: string | undefined; keyText: string; setKeyText: (value: string) => void; keySaved: boolean;
  onPassed?: ((test: AgentTest) => void) | undefined;
}) {
  const { request } = useSession();
  const [test, setTest] = useState<{ ok?: boolean; text: string }>();
  async function check() {
    setTest({ text: "Testing…" });
    const tested = { endpointUrl: form.endpointUrl.trim(), secretHeader: form.secretHeader, keyText };
    try {
      const result = await testRemoteAgent(request, { endpointUrl: tested.endpointUrl, ...(botId ? { botId } : {}),
        ...(keyText ? { credential: { header: form.secretHeader.trim(), value: keyText } } : {}) });
      if (result.ok) onPassed?.({ ...tested, identity: result.identity });
      setTest(result.ok ? { ok: true, text: "The agent answered." } : { ok: false, text: agentProblem(result.reason) });
    } catch { setTest({ ok: false, text: "Could not test the connection. Check your connection and try again." }); }
  }
  return <>
    <TextField label="Agent address" testID="bot-endpoint" value={form.endpointUrl} editable={!disabled} inputMode="url" autoCapitalize="none" autoCorrect={false}
      placeholder="https://agent.example.com/" note="The agent's AG-UI address. It picks its own model."
      onChangeText={(endpointUrl) => { setTest(undefined); update({ endpointUrl }); }} />
    <TextField label="Key" testID="bot-key" value={keyText} editable={!disabled} secureTextEntry autoCapitalize="none" autoCorrect={false} autoComplete="off" maxLength={4096}
      placeholder={keySaved ? "Saved. Type to replace it." : "Optional"} onChangeText={setKeyText} />
    {(keySaved || !!keyText) && <TextField label="Key header" value={form.secretHeader} editable={!disabled} autoCapitalize="none" autoCorrect={false} maxLength={128}
      onChangeText={(secretHeader) => update({ secretHeader })} />}
    {keySaved && <Button label="Remove the saved key" secondary disabled={disabled} onPress={() => update({ secretId: null })} />}
    <View className="gap-1.5">
      <Button label="Test connection" secondary disabled={disabled || !form.endpointUrl.trim() || test?.text === "Testing…"} onPress={() => { void check(); }} />
      {test && <Text accessibilityLiveRegion="polite" className={test.ok === false ? "text-destructive" : "text-muted-foreground"}>{test.text}</Text>}
    </View>
  </>;
}
