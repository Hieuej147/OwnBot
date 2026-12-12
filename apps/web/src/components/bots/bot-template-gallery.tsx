import { useId, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { BOT_TEMPLATE_MAX_BYTES, CLI_APPROVAL_LIMIT, PROVIDER_NAMES, PROVIDER_NATIVE_APPROVALS, ProviderIdSchema, type BotTemplatePreview, type InstallBotTemplate } from "@ownbot/contracts";
import { creatableProviders } from "../../lib/bots/bot-runtime";
import { botTemplateErrorMessage, listBotTemplates, previewBotTemplate } from "../../lib/bots/templates";
import { catalogAttribution, catalogCategories, catalogSources, matchesCatalogSearch } from "../../lib/catalog";
import { useProviderModels, useProviderSettings } from "../../lib/providers/queries";
import SkillCompatibilityNote from "../skills/skill-compatibility-note";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select } from "../ui/select";
import { Avatar } from "./bot-avatar";
import BotModelInput from "./bot-model-input";

type RuntimeOverride = NonNullable<InstallBotTemplate["runtimeOverride"]>;

interface Selection {
  preview: BotTemplatePreview;
  input: InstallBotTemplate;
  runtimeOverride?: RuntimeOverride;
}

export default function BotTemplateGallery({ onInstall, onBack }: {
  onInstall: (input: InstallBotTemplate) => Promise<void>;
  onBack: () => void;
}) {
  const { data: templates, isPending, isError, refetch } = useQuery({ queryKey: ["bot-templates"], queryFn: listBotTemplates, retry: false });
  const input = useRef<HTMLInputElement>(null);
  const categoryId = useId();
  const sourceId = useId();
  const [selection, setSelection] = useState<Selection>();
  const [messages, setMessages] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("");
  const [source, setSource] = useState("");
  const visibleTemplates = templates?.filter((entry) => (!category || entry.category === category) &&
    (!source || entry.preview.skills.some((skill) => skill.catalogSource === source)) &&
    matchesCatalogSearch(search, entry.preview.name, entry.preview.title, entry.preview.description, ...entry.preview.skills.map(({ name }) => name)));
  const selectedId = selection && "builtinId" in selection.input ? selection.input.builtinId : undefined;
  const currentSelection = selectedId && !visibleTemplates?.some(({ id }) => id === selectedId) ? undefined : selection;

  async function openFile(file: File) {
    setSelection(undefined);
    setMessages([]);
    if (file.size > BOT_TEMPLATE_MAX_BYTES) {
      setMessages(["A template JSON file must be at most 1 MB."]);
      return;
    }
    setPending(true);
    try {
      const result = await previewBotTemplate(file);
      if (result.preview) {
        const template: unknown = JSON.parse(await file.text());
        setSelection({ preview: result.preview, input: { template } });
      } else {
        setMessages(result.problems.map(({ message }) => message));
      }
    } catch (error) {
      setMessages([botTemplateErrorMessage(error, "Could not preview this template file.")]);
    } finally {
      setPending(false);
    }
  }

  async function create() {
    if (!currentSelection) return;
    setMessages([]);
    setPending(true);
    try {
      const { input, runtimeOverride } = currentSelection;
      await onInstall(runtimeOverride ? {
        ...input, runtimeOverride: { ...runtimeOverride, modelId: runtimeOverride.modelId?.trim() || null },
      } : input);
    } catch (error) {
      setMessages([botTemplateErrorMessage(error, "Could not create a bot from this template.")]);
    } finally {
      setPending(false);
    }
  }

  return (
    <section aria-label="Start from a template" className="grid gap-3">
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" disabled={pending} onClick={onBack}>From scratch</Button>
        <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => input.current?.click()}>Import file…</Button>
        <input type="file" accept=".json,application/json" aria-label="Template file" hidden ref={input} disabled={pending}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) void openFile(file);
          }} />
      </div>
      {isPending && <p role="status" className="text-sm text-muted-foreground">Loading templates…</p>}
      {isError && (
        <div className="flex items-center gap-2 text-sm">
          <p role="alert">Could not load built-in templates.</p>
          <Button type="button" variant="outline" size="sm" onClick={() => void refetch()}>Retry</Button>
        </div>
      )}
      {templates && <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
        <label className="grid gap-1 text-sm">Search templates
          <Input type="search" value={search} onChange={(event) => setSearch(event.currentTarget.value)} />
        </label>
        <div className="grid gap-1 text-sm">
          <label htmlFor={categoryId}>Category</label>
          <Select id={categoryId} value={category} onChange={(event) => setCategory(event.currentTarget.value)}>
            <option value="">All categories</option>
            {Object.entries(catalogCategories).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </Select>
        </div>
        <div className="grid gap-1 text-sm">
          <label htmlFor={sourceId}>Skill source</label>
          <Select id={sourceId} value={source} onChange={(event) => setSource(event.currentTarget.value)}>
            <option value="">All sources</option>
            {Object.entries(catalogSources).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </Select>
        </div>
      </div>}
      {visibleTemplates?.length === 0 && <p role="status" className="text-sm text-muted-foreground">No templates match your filters.</p>}
      {!!visibleTemplates?.length && <div className="grid max-h-56 grid-cols-2 gap-2 overflow-y-auto p-1">
        {visibleTemplates.map(({ id, preview }) => (
          <Button key={id} type="button" variant="outline" disabled={pending}
            aria-pressed={selectedId === id}
            className="h-auto justify-start whitespace-normal px-3 py-2 text-left aria-pressed:border-primary"
            onClick={() => { setMessages([]); setSelection({ preview, input: { builtinId: id } }); }}>
            <Avatar bot={{ id, avatar: preview.avatar, color: preview.color }} size="sm" />
            {preview.name}
          </Button>
        ))}
      </div>}
      {currentSelection && <TemplatePreview preview={currentSelection.preview} pending={pending}
        runtimeOverride={currentSelection.runtimeOverride}
        onRuntimeChange={(runtimeOverride) => setSelection({ ...currentSelection, runtimeOverride })} />}
      {messages.length > 0 && <div role="alert" className="grid gap-1 break-words text-sm text-destructive">{messages.map((message) => <p key={message}>{message}</p>)}</div>}
      {currentSelection && <Button type="button" disabled={pending} onClick={() => void create()}>Create bot</Button>}
    </section>
  );
}

function TemplatePreview({ preview, pending, runtimeOverride, onRuntimeChange }: {
  preview: BotTemplatePreview; pending: boolean; runtimeOverride?: RuntimeOverride; onRuntimeChange(runtime: RuntimeOverride): void;
}) {
  const { name, title, description, avatar, color, runtime, suggestedRuntime, skills, routines } = preview;
  const providerInputId = useId();
  const modelInputId = useId();
  const selected = runtimeOverride ?? runtime;
  const provider = selected?.provider ?? null;
  const modelId = selected?.modelId ?? "";
  const settings = useProviderSettings();
  const choices = creatableProviders(settings.data?.providers);
  const providers = choices?.known ? choices.ids : [];
  const catalog = useProviderModels(provider);
  const effort = runtime?.provider === provider && (runtime.modelId ?? "") === modelId ? runtime.thinkingLevel : null;
  return (
    <section aria-label="Template preview" className="grid gap-3 break-words rounded-lg border bg-muted/30 p-4 text-sm">
      <div className="flex items-center gap-3">
        {avatar && <Avatar bot={{ id: avatar.seed ?? "000000", avatar, color }} size="tile" aria-label="Avatar preview" />}
        <div className="min-w-0">
          <h2 className="font-semibold">{name}</h2>
          {title && <p className="text-muted-foreground">{title}</p>}
        </div>
      </div>
      {description && <p>{description}</p>}
      <div className="grid gap-2">
        <div className="grid gap-2 sm:grid-cols-2">
          <div className="grid min-w-0 content-start gap-1.5">
            <label htmlFor={providerInputId} className="font-medium">Provider</label>
            <Select id={providerInputId} value={provider ?? ""} disabled={pending || providers.length === 0}
              aria-describedby={provider && PROVIDER_NATIVE_APPROVALS[provider] !== "enforced" ? `${providerInputId}-approvals` : undefined}
              onChange={(event) => onRuntimeChange({ provider: ProviderIdSchema.parse(event.currentTarget.value), modelId: null })}>
              {!provider && <option value="" disabled>{providers.length ? "Choose a provider" : settings.isPending ? "Loading providers…" : "No provider ready"}</option>}
              {provider && !providers.includes(provider) && <option value={provider}>{PROVIDER_NAMES[provider]}</option>}
              {providers.map((option) => <option key={option} value={option}>{PROVIDER_NAMES[option]}</option>)}
            </Select>
          </div>
          {provider && <div className="grid min-w-0 content-start gap-1.5">
            <label htmlFor={modelInputId} className="font-medium">Model</label>
            <BotModelInput id={modelInputId} value={modelId} models={catalog.data?.models} loading={catalog.isPending}
              disabled={pending} showNote onChange={(modelId) => onRuntimeChange({ provider, modelId })} />
          </div>}
        </div>
        {provider && PROVIDER_NATIVE_APPROVALS[provider] !== "enforced" && <p id={`${providerInputId}-approvals`} className="text-xs text-muted-foreground">{CLI_APPROVAL_LIMIT}</p>}
        {settings.isError && <p className="text-xs text-muted-foreground">Could not load available providers.</p>}
        {suggestedRuntime && suggestedRuntime.provider !== runtime?.provider && !providers.includes(suggestedRuntime.provider) && <p className="text-xs text-muted-foreground">{PROVIDER_NAMES[suggestedRuntime.provider]} is suggested by the template and unavailable on this host.</p>}
        {provider && <div className="text-xs text-muted-foreground">
          <p>The welcome message uses these settings.</p>
          {effort && <p>Effort · {effort}</p>}
        </div>}
      </div>
      <div>
        <h3 className="font-medium">Skills</h3>
        {skills.length === 0 ? <p className="text-muted-foreground">None</p> : (
          <ul className="grid gap-1">
            {skills.map((skill) => <li key={`${skill.kind}:${skill.name}`}>
              <span className="font-medium">{skill.name}</span>
              {skill.catalogSource && <span className="ml-2 text-xs text-muted-foreground">{catalogAttribution[skill.catalogSource]}</span>}
              <p className="text-muted-foreground">{skill.description}</p>
              <SkillCompatibilityNote slug={skill.name} source={skill.catalogSource} />
            </li>)}
          </ul>
        )}
      </div>
      {routines.length > 0 && <div><h3 className="font-medium">Routines (installed disabled)</h3><ul>{routines.map(({ name }) => <li key={name}>{name}</li>)}</ul></div>}
    </section>
  );
}
