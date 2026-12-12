import type { SkillApprovalPreview } from "@ownbot/contracts";

export function SkillWarnings({ warnings }: { warnings?: readonly string[] }) {
  if (!warnings?.length) return null;
  return <div role="status" aria-label="Skill warnings" className="grid gap-1 rounded-md border bg-muted p-2 text-sm">
    {warnings.map((warning) => <p key={warning}>{warning}</p>)}
  </div>;
}

export function SkillPackageDetails({ name, description, content, files, warnings }: SkillApprovalPreview) {
  const markdownSize = new TextEncoder().encode(content).length;
  return <div className="grid min-w-0 gap-2 text-sm">
    <p className="break-words font-medium">{name}</p>
    <p className="break-words text-muted-foreground">{description}</p>
    <SkillWarnings warnings={warnings} />
    <ul aria-label="Skill files" className="max-h-48 overflow-auto rounded-md border p-2 text-xs">
      <li>SKILL.md · {markdownSize.toLocaleString()} bytes</li>
      {files.map(({ path, size }) => <li key={path} className="break-all">{path} · {size.toLocaleString()} bytes</li>)}
    </ul>
    <pre tabIndex={0} aria-label="SKILL.md" className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 text-xs">{content}</pre>
  </div>;
}
