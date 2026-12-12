import { useCallback, useState, type FormEvent } from "react";
import { SKILL_LIBRARY_LIMIT, SKILL_MAX_BYTES, parseSkillMarkdown, type SkillSummary, type WriteSkillRevision } from "@ownbot/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { usePageSidebar } from "../../app/use-page-sidebar";
import PageShell from "../../components/layout/page-shell";
import SkillDiff from "../../components/skills/skill-diff";
import SkillCompatibilityNote from "../../components/skills/skill-compatibility-note";
import { SkillFilters, useSkillFilters } from "../../components/skills/skill-filters";
import SkillImport, { type SkillImportMode } from "../../components/skills/skill-import";
import { SkillPackageDetails, SkillWarnings } from "../../components/skills/skill-package-details";
import { Button } from "../../components/ui/button";
import { Input, fieldClassName } from "../../components/ui/input";
import { Textarea } from "../../components/ui/textarea";
import { catalogAttribution, catalogCategories } from "../../lib/catalog";
import { copySkill, deleteSkill, saveSkill, skillErrorText, skillQueries, useSkill, useSkillRevision, useSkills } from "../../lib/skills";

function SkillEditor({ skill, initialContent = "", onCancel, onSaved }: {
  skill?: SkillSummary; initialContent?: string; onCancel(): void; onSaved(id: string, warnings?: string[]): void;
}) {
  const [slug, setSlug] = useState(skill?.slug ?? "");
  const [content, setContent] = useState(initialContent);
  const [source, setSource] = useState<WriteSkillRevision["source"]>("paste");
  const [error, setError] = useState<string>();
  const [reading, setReading] = useState(false);
  const cache = useQueryClient();
  const save = useMutation({
    mutationFn: () => saveSkill({ slug, content, source }, skill?.id),
    onSuccess: async (saved) => {
      await cache.invalidateQueries({ queryKey: skillQueries });
      onSaved(saved.id, saved.warnings);
    },
  });
  const busy = reading || save.isPending;
  async function upload(file: File) {
    setReading(true);
    setError(undefined);
    try {
      if (file.name.toLowerCase() !== "skill.md") throw new Error("Choose a single SKILL.md file.");
      if (file.size > SKILL_MAX_BYTES) throw new Error("SKILL.md must be at most 256 KiB.");
      let markdown: string;
      try {
        markdown = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer());
      } catch {
        throw new Error("SKILL.md must be UTF-8 Markdown.");
      }
      setContent(markdown);
      setSource("upload");
      if (!skill && !slug) {
        const name = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*$/m.exec(markdown)?.[1]
          ?.match(/^name:[ \t]+["']?([a-z0-9-]{1,64})(?=["'\s]|$)/m)?.[1];
        if (name) setSlug(name);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not read SKILL.md.");
    } finally {
      setReading(false);
    }
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(undefined);
    const metadata = parseSkillMarkdown(content, slug);
    if ("error" in metadata) setError(metadata.error);
    else save.mutate();
  }
  return <form onSubmit={submit} aria-label={skill ? "New skill revision" : "New skill"} className="grid gap-3 rounded-lg border p-4">
    <label className="grid gap-1 text-sm">Slug
      <Input value={slug} disabled={busy || !!skill} onChange={(event) => setSlug(event.currentTarget.value)} required maxLength={64} placeholder="release-notes" />
    </label>
    <label className="grid gap-1 text-sm">Upload SKILL.md
      <Input type="file" accept=".md,text/markdown" disabled={busy} onChange={(event) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file) void upload(file);
      }} />
    </label>
    <label className="grid gap-1 text-sm">SKILL.md
      <Textarea className="min-h-48 font-mono" spellCheck={false} value={content} required disabled={busy}
        placeholder={"---\nname: release-notes\ndescription: Draft release notes.\n---\n"}
        onChange={(event) => { setContent(event.currentTarget.value); setSource("paste"); }} />
    </label>
    {(error || save.isError) && <p role="alert" className="text-sm text-destructive">{error ?? skillErrorText(save.error)}</p>}
    <div className="flex gap-2">
      <Button type="submit" disabled={busy}>{skill ? "Save new revision" : "Create skill"}</Button>
      <Button variant="outline" disabled={busy} onClick={onCancel}>Cancel</Button>
    </div>
  </form>;
}

function EditSkill({ skill, onCancel, onSaved }: { skill: SkillSummary; onCancel(): void; onSaved(id: string, warnings?: string[]): void }) {
  const revision = useSkillRevision(skill.id, skill.latestRevisionId);
  if (revision.isError) return <p role="alert" className="text-sm">Could not load SKILL.md. <Button variant="link" onClick={onCancel}>Back</Button></p>;
  if (!revision.data) return <p role="status" className="text-sm">Loading SKILL.md…</p>;
  return <SkillEditor skill={skill} initialContent={revision.data.content} onCancel={onCancel} onSaved={onSaved} />;
}

const SOURCE_LABELS = { paste: "Pasted", upload: "Uploaded", github: "GitHub", bot: "Bot", builtin: "Built-in" };

function BuiltinDetails({ skill, onSaved }: { skill: SkillSummary; onSaved(id: string): void }) {
  const revision = useSkillRevision(skill.id, skill.latestRevisionId);
  const [slug, setSlug] = useState(`${skill.slug}-copy`);
  const cache = useQueryClient();
  const copy = useMutation({
    mutationFn: () => copySkill(skill.id, slug),
    async onSuccess(result) {
      await cache.invalidateQueries({ queryKey: skillQueries });
      onSaved(result.id);
    },
  });
  return <>
    {skill.catalog && <p className="text-sm text-muted-foreground">{catalogAttribution[skill.catalog.source]} · {catalogCategories[skill.catalog.category]}</p>}
    <SkillCompatibilityNote slug={skill.slug} source={skill.catalog?.source} />
    {revision.data && <SkillPackageDetails {...revision.data} name={skill.name} description={skill.description} />}
    {revision.isError && <p role="alert">Could not load the built-in skill.</p>}
    <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); copy.mutate(); }}>
      <label className="grid gap-1 text-sm">New slug
        <Input value={slug} onChange={(event) => setSlug(event.currentTarget.value)} maxLength={64} pattern="[a-z0-9\-]+" required />
      </label>
      <Button type="submit" disabled={copy.isPending}>Copy to my library</Button>
      {copy.isError && <p role="alert" className="text-sm text-destructive">{skillErrorText(copy.error)}</p>}
    </form>
  </>;
}

function SkillHistory({ skillId, onEdit, onUpdate, onCopied }: {
  skillId: string; onEdit(skill: SkillSummary): void; onUpdate?: (skill: SkillSummary) => void; onCopied(id: string): void;
}) {
  const skill = useSkill(skillId);
  const [from, setFrom] = useState<string>();
  const [to, setTo] = useState<string>();
  if (skill.isError) return <p role="alert" className="text-sm">Could not load this skill.</p>;
  if (!skill.data) return <p role="status" className="text-sm">Loading skill…</p>;
  const current = skill.data;
  const first = from ?? current.revisions[1]?.revisionId ?? current.latestRevisionId;
  const second = to ?? current.latestRevisionId;
  return <section aria-label={`${current.name} revisions`} className="grid min-w-0 gap-3 rounded-lg border p-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="font-medium">{current.name} revisions</h2>
      {!current.readOnly && <div className="flex flex-wrap gap-2">
        {current.github && onUpdate && <Button size="sm" variant="outline" onClick={() => onUpdate(current)}>Update from GitHub</Button>}
        <Button size="sm" variant="outline" onClick={() => onEdit(current)}>Edit skill</Button>
      </div>}
    </div>
    {current.readOnly && <BuiltinDetails skill={current} onSaved={onCopied} />}
    <ul aria-label="Revisions" className="grid max-h-40 gap-1 overflow-auto text-sm">
      {current.revisions.map((revision) => <li key={revision.revisionId}>
        r{revision.number} · {SOURCE_LABELS[revision.source]}{revision.github && ` · ${revision.github.commit.slice(0, 12)}`}
        {!current.readOnly && ` · ${new Date(revision.createdAt).toLocaleString()}`}
      </li>)}
    </ul>
    {current.revisions.length > 1 && <>
      <div className="grid grid-cols-2 gap-2">
        <label className="grid gap-1 text-sm">From revision
          <select className={fieldClassName} value={first} onChange={(event) => setFrom(event.currentTarget.value)}>
            {current.revisions.map((revision) => <option key={revision.revisionId} value={revision.revisionId}>r{revision.number}</option>)}
          </select>
        </label>
        <label className="grid gap-1 text-sm">To revision
          <select className={fieldClassName} value={second} onChange={(event) => setTo(event.currentTarget.value)}>
            {current.revisions.map((revision) => <option key={revision.revisionId} value={revision.revisionId}>r{revision.number}</option>)}
          </select>
        </label>
      </div>
      <SkillDiff skillId={skillId} from={first} to={second} />
    </>}
  </section>;
}

export default function SkillsPage() {
  const { openSidebar } = usePageSidebar();
  const library = useSkills();
  const cache = useQueryClient();
  const [editing, setEditing] = useState<SkillSummary | "new">();
  const [importing, setImporting] = useState<SkillImportMode>();
  const [importMessage, setImportMessage] = useState<string>();
  const [saveWarnings, setSaveWarnings] = useState<string[]>();
  const [selected, setSelected] = useState<string>();
  const [confirmDelete, setConfirmDelete] = useState<string>();
  const filters = useSkillFilters(library.data?.skills ?? []);
  const revealSkill = useCallback((element: HTMLDivElement | null) => element?.scrollIntoView({ block: "nearest" }), []);
  const remove = useMutation({
    mutationFn: deleteSkill,
    onSuccess: async (_result, id) => {
      if (selected === id) setSelected(undefined);
      setConfirmDelete(undefined);
      cache.removeQueries({ queryKey: [...skillQueries, "revision", id] });
      cache.removeQueries({ queryKey: [...skillQueries, "skill", id] });
      await cache.invalidateQueries({ queryKey: skillQueries });
    },
  });
  const saved = (skillId: string, warnings?: string[]) => {
    setEditing(undefined);
    setSelected(skillId);
    setSaveWarnings(warnings);
  };
  const startImport = (mode: SkillImportMode) => { setImportMessage(undefined); setSaveWarnings(undefined); setImporting(mode); };
  const startEdit = (skill: SkillSummary | "new") => { setSaveWarnings(undefined); setEditing(skill); };
  const cancel = () => setEditing(undefined);
  const busy = !!editing || !!importing;
  const githubEnabled = library.data?.githubImportEnabled === true;
  const groups = new Map<string, SkillSummary[]>();
  for (const skill of filters.visible) {
    const group = skill.catalog ? catalogCategories[skill.catalog.category] : "My skills";
    const skills = groups.get(group) ?? [];
    skills.push(skill);
    groups.set(group, skills);
  }
  return <PageShell title="Skills" description="Manage reusable SKILL.md files. Each bot pins the revision it uses." onOpenSidebar={openSidebar}>
    <div className="grid min-w-0 gap-4">
      <div className="flex items-center justify-between gap-2">
        {library.data && <p className="text-sm text-muted-foreground">{library.data.skills.filter((skill) => !skill.readOnly).length} of {SKILL_LIBRARY_LIMIT} skills</p>}
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => startImport({ kind: "package" })} disabled={busy}>Import</Button>
          {githubEnabled && <Button variant="outline" onClick={() => startImport({ kind: "github" })} disabled={busy}>Import from GitHub</Button>}
          <Button onClick={() => startEdit("new")} disabled={busy}>New skill</Button>
        </div>
      </div>
      {importing && <SkillImport mode={importing} onCancel={() => setImporting(undefined)} onSaved={(id, status, warnings) => {
        setImporting(undefined);
        setImportMessage(status === "unchanged" ? "The GitHub skill is already up to date." : undefined);
        saved(id, warnings);
      }} />}
      {importMessage && <p role="status" className="text-sm">{importMessage}</p>}
      <SkillWarnings warnings={saveWarnings} />
      {editing === "new" && <SkillEditor onCancel={cancel} onSaved={saved} />}
      {editing && editing !== "new" && <EditSkill key={editing.id} skill={editing} onCancel={cancel} onSaved={saved} />}
      {library.isPending && <p role="status" className="text-sm">Loading skills…</p>}
      {library.isError && <p role="alert" className="text-sm">Could not load skills. <Button variant="link" onClick={() => void library.refetch()}>Try again</Button></p>}
      {remove.isError && <p role="alert" className="text-sm text-destructive">{skillErrorText(remove.error)}</p>}
      {library.data?.skills.length === 0 && <p className="text-sm text-muted-foreground">Your skill library is empty.</p>}
      {!!library.data?.skills.length && <SkillFilters {...filters} />}
      {selected && !busy && <div key={selected} ref={revealSkill} className="min-w-0">
        <SkillHistory skillId={selected} onEdit={startEdit} onCopied={saved}
          onUpdate={githubEnabled ? (skill) => startImport({ kind: "github", updateSkillId: skill.id, url: skill.github?.url }) : undefined} />
      </div>}
      {!!library.data?.skills.length && groups.size === 0 && <p role="status" className="text-sm text-muted-foreground">No skills match your filters.</p>}
      {groups.size > 0 && <ul aria-label="Skill library" className="grid gap-4">
        {[...groups].map(([group, skills]) => <li key={group} className="grid gap-2">
          <h2 className="text-sm font-medium">{group}</h2>
          <ul className="divide-y rounded-lg border">
            {skills.map((skill) => <li key={skill.id} className="grid gap-1 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Button variant="link" className="h-auto p-0" onClick={() => setSelected(skill.id)} disabled={busy}>{skill.name}</Button>
                <span className="text-sm text-muted-foreground">
                  {skill.catalog ? catalogAttribution[skill.catalog.source] : skill.readOnly ? "Built-in" : `r${skill.latestRevisionNumber}`}
                </span>
              </div>
              <p className="break-words text-sm text-muted-foreground">{skill.description}</p>
              <SkillCompatibilityNote slug={skill.slug} source={skill.catalog?.source} />
              {!skill.readOnly && (confirmDelete === skill.id ? <div className="flex flex-wrap items-center gap-2 text-sm">
                <span>Delete this skill from your library and every bot using it?</span>
                <Button size="sm" variant="destructive" disabled={remove.isPending} onClick={() => remove.mutate(skill.id)}>Confirm delete</Button>
                <Button size="sm" variant="outline" disabled={remove.isPending} onClick={() => setConfirmDelete(undefined)}>Cancel</Button>
              </div> : <div><Button size="sm" variant="ghost" disabled={busy || remove.isPending} onClick={() => setConfirmDelete(skill.id)}>Delete</Button></div>)}
            </li>)}
          </ul>
        </li>)}
      </ul>}
    </div>
  </PageShell>;
}
