import { useState, type FormEvent } from "react";
import { SKILL_PACKAGE_MAX_BYTES, SKILL_PACKAGE_MAX_FILES, SKILL_UPLOAD_MAX_BYTES, type SkillImportPreview } from "@ownbot/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { previewGithubSkill, previewSkillUpload, saveGithubSkill, saveSkillUpload, skillErrorText, skillQueries } from "../../lib/skills";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SkillFileChanges, SkillMarkdownDiff } from "./skill-diff";
import { SkillPackageDetails } from "./skill-package-details";

export type SkillImportMode = { kind: "package" } | { kind: "github"; updateSkillId?: string; url?: string };

export default function SkillImport({ mode, onCancel, onSaved }: {
  mode: SkillImportMode; onCancel(): void; onSaved(id: string, status: "saved" | "unchanged", warnings?: string[]): void;
}) {
  const cache = useQueryClient();
  const updateSkillId = mode.kind === "github" ? mode.updateSkillId : undefined;
  const [url, setUrl] = useState(mode.kind === "github" ? mode.url ?? "" : "");
  const [upload, setUpload] = useState<File | FormData>();
  const [preview, setPreview] = useState<SkillImportPreview>();
  const [choices, setChoices] = useState<{ url: string; commit: string; paths: string[] }>();
  const [inputError, setInputError] = useState<string>();
  const inspect = useMutation({
    mutationFn: (selection?: { path: string; commit: string; url: string }) => mode.kind === "package"
      ? previewSkillUpload(upload!) : previewGithubSkill({ url, updateSkillId, ...selection }),
    onSuccess(result) {
      if (result.kind === "choices") setChoices({ url, ...result });
      else { setPreview(result); setChoices(undefined); }
    },
  });
  const save = useMutation({
    mutationFn: () => {
      const { digest, previous, github } = preview!;
      const confirmation = { digest, expectedRevisionId: previous?.revisionId ?? null };
      return github ? saveGithubSkill({ ...github, updateSkillId, confirmation }) : saveSkillUpload(upload!, confirmation);
    },
    async onSuccess({ status, skill, warnings }) {
      await cache.invalidateQueries({ queryKey: skillQueries });
      onSaved(skill.id, status, warnings);
    },
  });
  const busy = inspect.isPending || save.isPending;

  function selectFiles(files: FileList | null, directory: boolean) {
    setPreview(undefined);
    setUpload(undefined);
    setInputError(undefined);
    inspect.reset();
    save.reset();
    if (!files?.length) return;
    if (!directory) {
      const file = files[0]!;
      if (file.size > SKILL_UPLOAD_MAX_BYTES) { setInputError("The ZIP exceeds the upload limit."); return; }
      setUpload(file);
      return;
    }
    const selected = Array.from(files);
    if (selected.length > SKILL_PACKAGE_MAX_FILES || selected.reduce((sum, file) => sum + file.size, 0) > SKILL_PACKAGE_MAX_BYTES) {
      setInputError("A skill may contain at most 200 files and 10 MiB of data.");
      return;
    }
    const form = new FormData();
    for (const file of selected) form.append(file.webkitRelativePath, file, file.name);
    setUpload(form);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (preview) save.mutate();
    else inspect.mutate(undefined);
  }

  return <form onSubmit={submit} aria-label="Import skill" className="grid min-w-0 gap-3 rounded-lg border p-4">
    {!preview && mode.kind === "package" && <>
      <label className="grid gap-1 text-sm">Upload ZIP
        <Input type="file" accept=".zip,application/zip" disabled={busy} onChange={(event) => {
          selectFiles(event.currentTarget.files, false);
          event.currentTarget.value = "";
        }} />
      </label>
      <label className="grid gap-1 text-sm">Upload folder
        <Input type="file" multiple {...{ webkitdirectory: "" }} disabled={busy} onChange={(event) => {
          selectFiles(event.currentTarget.files, true);
          event.currentTarget.value = "";
        }} />
      </label>
      {upload && <p className="text-xs text-muted-foreground">{upload instanceof File ? upload.name : "Folder selected"}</p>}
    </>}
    {!preview && mode.kind === "github" && <label className="grid gap-1 text-sm">GitHub repository or directory URL
      <Input type="url" value={url} readOnly={!!updateSkillId} disabled={busy} maxLength={2048} required onChange={(event) => {
        setUrl(event.currentTarget.value); setChoices(undefined); inspect.reset(); save.reset();
      }} />
    </label>}
    {choices && <ul aria-label="Skills found on GitHub" className="grid max-h-60 gap-1 overflow-auto rounded-md border p-2">
      {choices.paths.map((path) => <li key={path}>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => inspect.mutate({ path, commit: choices.commit, url: choices.url })}>
          {path || "Repository root"}
        </Button>
      </li>)}
    </ul>}
    {preview && <section aria-label="Skill import preview" className="grid min-w-0 gap-3">
      <SkillPackageDetails {...preview} />
      {preview.github && <p className="break-all text-xs text-muted-foreground">GitHub commit {preview.github.commit}</p>}
      {preview.previous && <>
        <p className="text-sm font-medium">Changes from revision {preview.previous.number}</p>
        <SkillMarkdownDiff before={preview.previous.content} after={preview.content} />
        <SkillFileChanges before={preview.previous.files} after={preview.files} />
      </>}
    </section>}
    {(inputError || inspect.isError || save.isError) && <p role="alert" className="text-sm text-destructive">{inputError ?? skillErrorText(save.error ?? inspect.error)}</p>}
    <div className="flex flex-wrap gap-2">
      <Button type="submit" disabled={busy || (mode.kind === "package" && !upload)}>{preview ? "Save skill" : "Preview import"}</Button>
      {preview && <Button type="button" variant="outline" disabled={busy} onClick={() => { setPreview(undefined); save.reset(); inspect.reset(); }}>Back</Button>}
      <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>Cancel</Button>
    </div>
  </form>;
}
