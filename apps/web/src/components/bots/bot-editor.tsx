import { useEffect, useId, useState, type FormEvent, type ReactNode } from "react";
import {
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_INSTRUCTIONS_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  BOT_TITLE_MAX_LENGTH,
} from "@ownbot/contracts";
import { remoteAgentProfile, workspaceBotProviderIds } from "@ownbot/client-core";
import type { BotInput, BotPatch, BotRecord, NewBotInput } from "../../lib/bots/types";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { RUNTIME_OPTIONS, type RuntimeKind, creatableProviders, endpointUrlError, runtimeOf, sameRuntime } from "../../lib/bots/bot-runtime";
import AvatarOptionGroup from "./avatar-option-group";
import RemoteAgentConnection, { type RemoteAgentTested } from "./remote-agent-connection";
import { createSecret, deleteSecret, rotateSecret } from "../../lib/bots/remote-agent";
import BotModelInput from "./bot-model-input";
import { REMOTE_AGENT_DEFAULT_SECRET_HEADER, RichUiModeSchema, BusyMessageModeSchema, CLI_APPROVAL_LIMIT, PROVIDER_NAMES, PROVIDER_NATIVE_APPROVALS, ProviderIdSchema, ThinkingLevelSchema, workspaceOwnerModel, type BusyMessageMode, type ThinkingLevel } from "@ownbot/contracts";
import { useDraftState } from "../account/draft-guard";
import { useWorkspaceProviders, useProviderModels, useProviderSettings } from "../../lib/providers/queries";
import { useSkills } from "../../lib/skills";
import SkillPicker from "../skills/skill-picker";

export function Field({ label, htmlFor, children }: { label: string; htmlFor: string; children: ReactNode }) {
  return (
    <div className="grid gap-1.5">
      <label htmlFor={htmlFor} className="text-sm font-medium">
        {label}
      </label>
      {children}
    </div>
  );
}

/** Starting text of a new bot's form, e.g. from a template; every field stays editable. */
export type BotDraft = Pick<BotInput, "name" | "description" | "instructions">;

type BotEditorProps = {
  /** Shows a Cancel button when given. */
  onCancel?: () => void;
  member?: boolean;
  privateWorkspace?: boolean | undefined;
  voiceEnabled?: boolean;
  section?: "general" | "instructions" | "runtime";
} & (
  /** A new bot: only ready providers are offered; with none, onConnectProvider opens the provider settings. */
  | { bot: null; onSave: (input: BotInput & Pick<NewBotInput, "skillIds">) => Promise<void>; draft?: BotDraft; onConnectProvider?: () => void }
  /** An edit saves only the fields the form changed since it opened (or last saved). */
  | { bot: BotRecord; onSave: (patch: BotPatch) => Promise<void> }
);

/** The editable fields of a stored bot, as the form would submit them unchanged. */
function storedFields(bot: BotRecord): BotInput {
  return {
    name: bot.name, title: bot.title ?? "", description: bot.description, instructions: bot.instructions, modelId: bot.modelId,
    runtime: bot.runtime, thinkingLevel: bot.thinkingLevel ?? null, reasoningDisplay: bot.reasoningDisplay ?? "on",
    busyMessageMode: bot.busyMessageMode ?? null, richUi: bot.richUi ?? "auto",
    remoteFilesInPages: bot.remoteFilesInPages ?? true,
    voice: bot.voice ?? null,
  };
}

/**
 * The fields of `after` that differ from `before`. Another tab (or section) may have saved other
 * fields since this form opened; sending its stale copies of them would overwrite that save.
 */
function changedFields(before: BotInput, after: BotInput): BotPatch {
  return {
    ...(after.name !== before.name ? { name: after.name } : {}),
    ...((after.title ?? "") !== (before.title ?? "") ? { title: after.title ?? "" } : {}),
    ...(after.description !== before.description ? { description: after.description } : {}),
    ...(after.instructions !== before.instructions ? { instructions: after.instructions } : {}),
    ...(after.modelId !== before.modelId ? { modelId: after.modelId } : {}),
    ...(!sameRuntime(after.runtime, before.runtime) ? { runtime: after.runtime } : {}),
    ...(after.thinkingLevel !== before.thinkingLevel ? { thinkingLevel: after.thinkingLevel } : {}),
    ...(after.richUi !== before.richUi ? { richUi: after.richUi } : {}),
    ...(after.remoteFilesInPages !== before.remoteFilesInPages ? { remoteFilesInPages: after.remoteFilesInPages } : {}),
    ...(after.reasoningDisplay !== before.reasoningDisplay ? { reasoningDisplay: after.reasoningDisplay } : {}),
    ...((after.busyMessageMode ?? null) !== (before.busyMessageMode ?? null) ? { busyMessageMode: after.busyMessageMode ?? null } : {}),
    ...((after.voice ?? null) !== (before.voice ?? null) ? { voice: after.voice ?? null } : {}),
  };
}

function originOf(url: string): string | null {
  return URL.canParse(url.trim()) ? new URL(url.trim()).origin : null;
}

/** A name for the secret that holds a remote agent's key, within the secret name rules. */
function secretName(botName: string): string {
  const safe = botName.replace(/[^A-Za-z0-9 _.-]/g, "").trim().slice(0, 40) || "bot";
  return `Remote agent ${safe} ${crypto.randomUUID().slice(0, 6)}`;
}

/** Create (bot = null) or edit form for a bot's name, description, instructions, runtime and model. */
export default function BotEditor(props: BotEditorProps) {
  const { bot, onCancel, section, member = false } = props;
  const creating = props.bot === null;
  const start = props.bot === null ? props.draft : undefined;
  const id = useId();
  const [name, setName] = useState(bot?.name ?? start?.name ?? "");
  const [title, setTitle] = useState(bot?.title ?? "");
  const [description, setDescription] = useState(bot?.description ?? start?.description ?? "");
  const [instructions, setInstructions] = useState(bot?.instructions ?? start?.instructions ?? "");
  const [modelId, setModelId] = useState(bot?.modelId ?? "");
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel | "">(bot?.thinkingLevel ?? "");
  const [showReasoning, setShowReasoning] = useState(bot?.reasoningDisplay !== "off");
  const [richUi, setRichUi] = useState(bot?.richUi ?? "auto");
  const [remoteFilesInPages, setRemoteFilesInPages] = useState(bot?.remoteFilesInPages ?? true);
  const [busyMode, setBusyMode] = useState<BusyMessageMode | "">(bot?.busyMessageMode ?? "");
  const [voice, setVoice] = useState(bot?.voice ?? "");
  const [runtimeKind, setRuntimeKind] = useState<RuntimeKind>(bot?.runtime.kind ?? "cli");
  const [endpointUrl, setEndpointUrl] = useState(bot?.runtime.kind === "agui_remote" ? bot.runtime.endpointUrl : "");
  const [provider, setProvider] = useState(bot?.runtime.kind === "cli" ? bot.runtime.provider : null);
  // The remote agent's key: the saved secret (kept unless removed) and a newly typed value.
  const savedRuntime = bot?.runtime.kind === "agui_remote" ? bot.runtime : null;
  const [savedSecretId, setSavedSecretId] = useState(savedRuntime?.secretId ?? null);
  const [secretHeader, setSecretHeader] = useState(savedRuntime?.secretHeader ?? REMOTE_AGENT_DEFAULT_SECRET_HEADER);
  const [keyValue, setKeyValue] = useState("");
  const [skillIds, setSkillIds] = useState(() => new Set<string>());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [urlError, setUrlError] = useState<string | null>(null);
  const workspaceCatalog = member || props.privateWorkspace === true;
  const runtimeLocked = !creating && member && bot?.workspaceOwned !== true;
  const providerSettings = useProviderSettings(creating && !workspaceCatalog);
  const workspaceProviders = useWorkspaceProviders(workspaceCatalog && runtimeKind === "cli" && (!section || section === "runtime"));
  const workspaceIds = workspaceProviders.data ? workspaceBotProviderIds(workspaceProviders.data) : [];
  const skillLibrary = useSkills(creating);
  const choice = !creating ? undefined : workspaceCatalog
    ? { known: true, ids: workspaceIds }
    : creatableProviders(providerSettings.data?.providers);
  const providerOptions = workspaceCatalog ? workspaceIds : choice?.ids ?? ProviderIdSchema.options;
  const firstReady = choice?.known ? choice.ids[0] : undefined;
  // Select the first provider from the active catalog.
  useEffect(() => {
    if (creating && provider === null && firstReady) setProvider(firstReady);
  }, [creating, provider, firstReady]);

  const remote = runtimeKind === "agui_remote";
  // A new external agent names itself: its identity comes from a passing connection test run
  // with the address and key in the form now, never from typed fields.
  const newAgent = creating && remote;
  const [passed, setPassed] = useState<RemoteAgentTested | null>(null);
  const passedTest = newAgent && passed?.endpointUrl === endpointUrl.trim() && passed.header === secretHeader && passed.keyValue === keyValue ? passed : null;
  const profile = passedTest ? remoteAgentProfile(passedTest.endpointUrl, passedTest.identity) : null;
  // A saved key follows the bot only while the address stays on the origin it was saved for.
  const sameOrigin = savedRuntime !== null && originOf(endpointUrl) === originOf(savedRuntime.endpointUrl);
  const keptSecret = savedSecretId && sameOrigin ? { secretId: savedSecretId, secretHeader: secretHeader.trim() } : null;
  const runtime = runtimeOf(runtimeKind, endpointUrl, provider, keptSecret);
  const catalogProvider = runtimeKind === "cli" && (!section || section === "runtime") ? provider : null;
  const catalog = useProviderModels(catalogProvider, member);
  const loadingModels = !member && catalogProvider !== null && catalog.isPending;
  const models = catalogProvider && !catalog.isError && catalog.data?.models.length ? catalog.data.models : undefined;
  const ownerModel = workspaceOwnerModel(workspaceProviders.data?.find(({ id }) => id === catalogProvider), bot?.memberPrivate ?? creating);
  const displayedModel = ownerModel === undefined ? modelId : ownerModel;
  const selectedModel = models?.find((entry) => displayedModel ? entry.id === displayedModel : entry.isDefault);
  const efforts = models && (ownerModel === undefined || selectedModel) ? selectedModel?.efforts ?? [] : ThinkingLevelSchema.options;
  const noEffort = selectedModel?.efforts.length === 0;
  const selectedEffort = thinkingLevel && efforts.includes(thinkingLevel) ? thinkingLevel : "";
  // A remote agent keeps its own thinking level: the server accepts only null for one.
  const fields: BotInput = {
    name: newAgent ? profile?.name ?? "" : name.trim(), ...(title.trim() || bot?.title ? { title: title.trim() } : {}),
    description: newAgent ? profile?.description ?? "" : description, instructions: remote ? bot?.instructions ?? "" : instructions,
    modelId: newAgent || ownerModel !== undefined ? null : modelId.trim() || null, runtime,
    thinkingLevel: remote ? null : thinkingLevel || null, reasoningDisplay: showReasoning ? "on" : "off",
    busyMessageMode: busyMode || null, richUi, remoteFilesInPages,
    ...(bot || voice.trim() ? { voice: voice.trim() || null } : {}),
  };
  // What the server held when the form opened or last saved; not the live `bot`, which a poll may
  // refresh with another tab's save that this form has not shown.
  const [base, setBase] = useState(() => (bot ? storedFields(bot) : fields));
  const currentProvider = workspaceCatalog ? (!creating && base.runtime.kind === "cli" ? base.runtime.provider : null) : provider;
  const retainedProvider = currentProvider && !providerOptions.includes(currentProvider) ? currentProvider : null;
  const selectedProvider = provider && (providerOptions.includes(provider) || provider === retainedProvider) ? provider : "";
  const changed = changedFields(base, fields);
  // A catalog can stop advertising a saved model or effort. Preserve the stored value until
  // the user changes the model, effort, or provider.
  const selectionChanged = bot === null || changed.modelId !== undefined || changed.thinkingLevel !== undefined || changed.runtime;
  const normalizedFields = models && selectionChanged ? { ...fields, thinkingLevel: selectedEffort || null } : fields;
  const submittedFields = bot && ownerModel !== undefined ? { ...normalizedFields, modelId: base.modelId } : normalizedFields;
  const patch = changedFields(base, submittedFields);
  const typedKey = remote && keyValue !== "";
  const unchanged = bot !== null && Object.keys(patch).length === 0 && !typedKey;
  const unavailableWorkspaceProvider = workspaceCatalog && !remote && creating && (provider === null || !providerOptions.includes(provider));
  const draft = JSON.stringify({ name, title, description, instructions, modelId, thinkingLevel, showReasoning, richUi, remoteFilesInPages, busyMode, voice, runtimeKind, endpointUrl, provider, savedSecretId, secretHeader, typedKey });
  const [savedDraft, setSavedDraft] = useState(draft);
  const clearDraft = useDraftState(bot !== null && draft !== savedDraft, saving);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (unavailableWorkspaceProvider || (newAgent && !passedTest)) return;
    if (runtime.kind === "cli" && !runtime.provider && (props.bot === null || patch.runtime)) return;
    setSaving(true);
    setError(null);
    setUrlError(null);
    const previousSecretId = bot?.runtime.kind === "agui_remote" ? bot.runtime.secretId ?? null : null;
    // A secret made for this save only, deleted again if the bot is not saved so a retry does not add another.
    let createdSecretId: string | null = null;
    try {
      let submitted = submittedFields;
      let secretId = keptSecret?.secretId ?? null;
      if (typedKey) {
        // A new key replaces the saved secret's value in place, or becomes a new secret.
        if (secretId) await rotateSecret(secretId, { value: keyValue });
        else secretId = createdSecretId = (await createSecret({ name: secretName(fields.name), value: keyValue })).id;
        submitted = { ...submittedFields, runtime: runtimeOf(runtimeKind, endpointUrl, provider, { secretId, secretHeader: secretHeader.trim() }) };
      }
      if (props.bot === null) await props.onSave({ ...submitted, ...(skillIds.size ? { skillIds: [...skillIds] } : {}) });
      else {
        const changes = changedFields(base, submitted);
        if (Object.keys(changes).length > 0) await props.onSave(changes);
      }
      // A removed key's secret is no longer sent anywhere; the secrets list keeps it if deleting fails.
      if (previousSecretId && previousSecretId !== (submitted.runtime.kind === "agui_remote" ? submitted.runtime.secretId : null)) {
        await deleteSecret(previousSecretId).catch(() => {});
      }
      setSavedSecretId(submitted.runtime.kind === "agui_remote" ? submitted.runtime.secretId ?? null : null);
      setKeyValue("");
      setBase(submitted);
      setSavedDraft(draft);
      clearDraft();
    } catch (cause) {
      if (createdSecretId) await deleteSecret(createdSecretId).catch(() => {});
      const aboutUrl = endpointUrlError(cause);
      if (aboutUrl) setUrlError(aboutUrl);
      else setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  }

  const runtimeGroup = <AvatarOptionGroup legend="Runtime" options={RUNTIME_OPTIONS} value={runtimeKind} onChange={setRuntimeKind} />;
  const behaviour = <>
      {!remote && <Field label="Show reasoning" htmlFor={`${id}-reasoning`}>
        <input id={`${id}-reasoning`} type="checkbox" checked={showReasoning} disabled={saving}
          className="size-4 accent-primary" onChange={(event) => setShowReasoning(event.target.checked)} />
      </Field>}
      {!remote && <Field label="Rich UI" htmlFor={`${id}-rich-ui`}>
        <Select id={`${id}-rich-ui`} value={richUi} disabled={saving}
          onChange={(event) => setRichUi(RichUiModeSchema.parse(event.target.value))}>
          <option value="auto">Auto</option>
          <option value="off">Off</option>
        </Select>
      </Field>}
      {!remote && <Field label="Remote files in pages" htmlFor={`${id}-remote-page-files`}>
        <input id={`${id}-remote-page-files`} type="checkbox" checked={remoteFilesInPages} disabled={saving}
          aria-describedby={`${id}-remote-page-files-description`} className="size-4 accent-primary"
          onChange={(event) => setRemoteFilesInPages(event.target.checked)} />
        <p id={`${id}-remote-page-files-description`} className="text-sm text-muted-foreground">
          A page that loads remote files can send its contents to those sites.
        </p>
      </Field>}
      {!remote && <Field label="Messages while working" htmlFor={`${id}-busy`}>
        <Select id={`${id}-busy`} value={busyMode} disabled={saving}
          onChange={(event) => setBusyMode(event.target.value === "" ? "" : BusyMessageModeSchema.parse(event.target.value))}>
          <option value="">Default (steer)</option>
          <option value="steer">Steer: read at the next step</option>
          <option value="queue">Queue: wait for the next turn</option>
        </Select>
      </Field>}
      {bot && (!member || props.voiceEnabled) && <Field label="Speech voice" htmlFor={`${id}-voice`}>
        <Input id={`${id}-voice`} value={voice} maxLength={100} placeholder="Use the host default"
          onChange={(event) => setVoice(event.target.value)} />
      </Field>}
  </>;

  return (
    <form onSubmit={submit} className={section ? "flex flex-1 flex-col gap-4" : "grid gap-4"}>
      <fieldset disabled={saving} className="grid min-w-0 flex-1 content-start gap-4">
      {(!section || section === "general") && !newAgent && <>
      <Field label="Name" htmlFor={`${id}-name`}>
        <Input
          id={`${id}-name`}
          value={name}
          onChange={(event) => setName(event.target.value)}
          maxLength={BOT_NAME_MAX_LENGTH}
          required
        />
      </Field>
      {remote && <Field label="Title" htmlFor={`${id}-title`}>
        <Input id={`${id}-title`} value={title} onChange={(event) => setTitle(event.target.value)} maxLength={BOT_TITLE_MAX_LENGTH}
          placeholder="Finance Operations" aria-describedby={`${id}-title-note`} />
        <p id={`${id}-title-note`} className="text-xs text-muted-foreground">
          The title appears on the bot profile.
        </p>
      </Field>}
      <Field label={creating ? "What should this bot help with?" : "Description"} htmlFor={`${id}-description`}>
        <Textarea
          id={`${id}-description`}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          maxLength={BOT_DESCRIPTION_MAX_LENGTH}
          rows={3}
          placeholder="What this bot is for"
        />
      </Field>
      </>}
      {!remote && (!section || section === "instructions") && <Field label="Instructions (system prompt)" htmlFor={`${id}-instructions`}>
        <Textarea
          id={`${id}-instructions`}
          value={instructions}
          onChange={(event) => setInstructions(event.target.value)}
          maxLength={BOT_INSTRUCTIONS_MAX_LENGTH}
          rows={section ? 16 : 6}
        />
      </Field>}
      {(!section || section === "runtime") && <>
      {((!creating && !runtimeLocked) || newAgent) && runtimeGroup}
      {runtimeKind === "cli" && choice?.known && choice.ids.length === 0 ? (
        <div className="grid gap-2 rounded-lg border border-border p-3">
          {workspaceCatalog
            ? <p className="text-sm">{workspaceProviders.isPending ? "Loading providers…" : workspaceProviders.isError ? "Could not load providers." : "No providers are available."}</p>
            : <p className="text-sm">No provider is ready yet. Connect one to run this bot.</p>}
          {props.bot === null && props.onConnectProvider ? (
            <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={props.onConnectProvider}>Connect a provider</Button>
          ) : null}
        </div>
      ) : runtimeKind === "cli" && !runtimeLocked && <Field label="Provider" htmlFor={`${id}-provider`}>
        <Select id={`${id}-provider`} value={selectedProvider}
          aria-describedby={provider && PROVIDER_NATIVE_APPROVALS[provider] !== "enforced" ? `${id}-provider-approvals` : undefined}
          onChange={(event) => {
            setProvider(ProviderIdSchema.parse(event.target.value));
            if (provider) {
              setModelId("");
              setThinkingLevel("");
            }
          }}>
          <option value="" disabled>Choose a provider</option>
          {retainedProvider && <option value={retainedProvider}>
            {PROVIDER_NAMES[retainedProvider]}{workspaceCatalog && workspaceProviders.data ? " (unavailable)" : ""}
          </option>}
          {providerOptions.map((option) => <option key={option} value={option}>{PROVIDER_NAMES[option]}</option>)}
        </Select>
        {provider === null && <p className="text-xs text-muted-foreground">Choose a provider to run this bot.</p>}
        {provider && PROVIDER_NATIVE_APPROVALS[provider] !== "enforced" && <p id={`${id}-provider-approvals`} className="text-xs text-muted-foreground">{CLI_APPROVAL_LIMIT}</p>}
      </Field>}
      {remote ? (!member && (
        <Field label="Agent endpoint URL" htmlFor={`${id}-endpoint`}>
          {/* Plain text, not type=url: the server's checks decide, and say why. */}
          <Input
            id={`${id}-endpoint`}
            value={endpointUrl}
            onChange={(event) => {
              setEndpointUrl(event.target.value);
              setUrlError(null);
            }}
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            placeholder="https://agent.example.com/"
            required
            aria-invalid={urlError !== null}
            aria-describedby={`${id}-endpoint-note${urlError ? ` ${id}-endpoint-error` : ""}`}
          />
          {urlError && (
            <p id={`${id}-endpoint-error`} role="alert" className="text-sm font-medium">
              {urlError}
            </p>
          )}
          <p id={`${id}-endpoint-note`} className="text-xs text-muted-foreground">
            The agent&apos;s AG-UI address. It picks its own model.
          </p>
          <RemoteAgentConnection id={id} endpointUrl={endpointUrl} botId={bot?.id ?? null} keySaved={keptSecret !== null}
            header={secretHeader} keyValue={keyValue} disabled={saving}
            onPassed={newAgent ? setPassed : undefined}
            onHeaderChange={setSecretHeader} onKeyChange={setKeyValue} onRemoveKey={() => setSavedSecretId(null)} />
          {newAgent && (profile ? (
            <section aria-label="Agent identity" className="grid gap-1 rounded-lg border border-border p-3">
              <p className="text-sm font-medium">{profile.name}</p>
              {profile.description && <p className="text-sm text-muted-foreground">{profile.description}</p>}
              {!profile.reported && <p className="text-xs text-muted-foreground">The agent did not report a name. You can rename it later in the bot settings.</p>}
            </section>
          ) : <p className="text-xs text-muted-foreground">Test the connection to read the agent&apos;s name.</p>)}
        </Field>
      )) : ownerModel !== undefined ? (
        <p className="text-sm text-muted-foreground">Model chosen by the host owner: {ownerModel === null ? "Provider default" : selectedModel?.name ?? ownerModel}</p>
      ) : member && catalogProvider && !workspaceProviders.data ? null : (
        <Field label="Model" htmlFor={`${id}-model`}>
          <BotModelInput id={`${id}-model`} value={modelId} models={models} loading={loadingModels} showNote={!!catalogProvider}
            onChange={(next) => {
              const entry = models?.find((candidate) => next ? candidate.id === next : candidate.isDefault);
              setModelId(next);
              if (models && thinkingLevel && !entry?.efforts.includes(thinkingLevel)) setThinkingLevel("");
            }} />
        </Field>
      )}
      {!newAgent && (!section || !remote) && <Field label={catalogProvider ? "Effort" : "Thinking level"} htmlFor={`${id}-thinking`}>
        <Select id={`${id}-thinking`} value={selectedEffort} disabled={remote || saving || loadingModels || efforts.length === 0}
          aria-describedby={noEffort ? `${id}-effort-note` : undefined}
          onChange={(event) => setThinkingLevel(event.target.value === "" ? "" : ThinkingLevelSchema.parse(event.target.value))}>
          <option value="">Provider default</option>
          {efforts.map((level) => <option key={level} value={level}>{level}</option>)}
        </Select>
        {noEffort && <p id={`${id}-effort-note`} className="text-xs text-muted-foreground">This model does not support effort settings.</p>}
        {remote && <p className="text-xs text-muted-foreground">The remote agent controls its thinking level.</p>}
      </Field>}
      {newAgent ? null : creating ? (
        <details className="grid gap-4 rounded-lg border border-border p-3 [&[open]>summary]:mb-4">
          <summary className="cursor-pointer text-sm font-medium">Advanced</summary>
          <div className="grid gap-4">{!member && runtimeGroup}{behaviour}</div>
        </details>
      ) : behaviour}
      </>}
      {creating && <details className="min-w-0 rounded-lg border border-border p-3 [&[open]>summary]:mb-4">
        <summary className="cursor-pointer text-sm font-medium">Skills{skillIds.size > 0 && ` (${skillIds.size})`}</summary>
        {skillLibrary.isPending && <p role="status" className="text-sm">Loading skills…</p>}
        {skillLibrary.isError && <p role="alert" className="text-sm">Could not load skills. <Button type="button" variant="link" onClick={() => void skillLibrary.refetch()}>Try again</Button></p>}
        {skillLibrary.data && <SkillPicker skills={skillLibrary.data.skills} enabled={skillIds} disabled={saving}
          emptyLabel="Your skill library is empty." onToggle={({ id }) => setSkillIds((current) => {
            const next = new Set(current);
            if (!next.delete(id)) next.add(id);
            return next;
          })} />}
      </details>}
      {error && (
        <p role="alert" className="text-sm font-medium">
          {error}
        </p>
      )}
      </fieldset>
      <div className={section ? "sticky -bottom-6 flex gap-2 border-t border-border bg-background/95 py-4 backdrop-blur" : "flex gap-2"}>
        <Button type="submit" disabled={saving || unchanged || unavailableWorkspaceProvider || (runtime.kind === "cli" && !runtime.provider && (bot === null || Boolean(patch.runtime))) || fields.name.length === 0 || (newAgent && !passedTest) || (remote && !member && endpointUrl.trim().length === 0)}>
          {saving ? "Saving…" : bot ? section ? "Save changes" : "Save" : "Create bot"}
        </Button>
        {onCancel && (
          <Button variant="outline" onClick={onCancel} disabled={saving}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}
