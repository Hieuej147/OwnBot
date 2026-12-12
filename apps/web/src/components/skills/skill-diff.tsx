import { useMemo } from "react";
import type { SkillImportPreview } from "@ownbot/contracts";
import { useSkillRevision } from "../../lib/skills";
import { Button } from "../ui/button";

type DiffKind = "same" | "removed" | "added";
type DiffGroup = { kind: DiffKind; lines: string[] };

function lineDiff(before: string, after: string): DiffGroup[] {
  const left = before.replaceAll("\r\n", "\n").split("\n");
  const right = after.replaceAll("\r\n", "\n").split("\n");
  let start = 0;
  while (start < left.length && left[start] === right[start]) start++;
  let endLeft = left.length;
  let endRight = right.length;
  while (endLeft > start && endRight > start && left[endLeft - 1] === right[endRight - 1]) {
    endLeft--;
    endRight--;
  }
  const groups: DiffGroup[] = [{ kind: "same", lines: left.slice(0, start) }];
  const append = (kind: DiffKind, line: string) => {
    const group = groups.at(-1);
    if (group?.kind === kind) group.lines.push(line);
    else groups.push({ kind, lines: [line] });
  };
  const width = endRight - start + 1;
  if ((endLeft - start + 1) * width <= 1_000_000) {
    const common = new Uint32Array((endLeft - start + 1) * width);
    for (let row = endLeft - 1; row >= start; row--) {
      for (let col = endRight - 1; col >= start; col--) {
        const at = (row - start) * width + col - start;
        common[at] = left[row] === right[col] ? common[at + width + 1]! + 1 : Math.max(common[at + width]!, common[at + 1]!);
      }
    }
    let row = start;
    let col = start;
    while (row < endLeft && col < endRight) {
      const at = (row - start) * width + col - start;
      if (left[row] === right[col]) { append("same", left[row++]!); col++; }
      else if (common[at + width]! >= common[at + 1]!) append("removed", left[row++]!);
      else append("added", right[col++]!);
    }
    groups.push({ kind: "removed", lines: left.slice(row, endLeft) }, { kind: "added", lines: right.slice(col, endRight) });
  } else {
    // A very large rewrite still shows the old and new text without a quadratic allocation.
    groups.push({ kind: "removed", lines: left.slice(start, endLeft) }, { kind: "added", lines: right.slice(start, endRight) });
  }
  groups.push({ kind: "same", lines: left.slice(endLeft) });
  return groups.filter(({ lines }) => lines.length > 0);
}

const style = { same: "", removed: "bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-100", added: "bg-green-100 text-green-900 dark:bg-green-950 dark:text-green-100" };
const prefix = { same: "  ", removed: "- ", added: "+ " };

export function SkillMarkdownDiff({ before, after }: { before: string; after: string }) {
  const groups = useMemo(() => lineDiff(before, after), [before, after]);
  if (before === after) return <p className="text-sm text-muted-foreground">No changes in SKILL.md.</p>;
  if (groups.every(({ kind }) => kind === "same")) return <p className="text-sm text-muted-foreground">Line endings changed.</p>;
  return <div tabIndex={0} role="region" aria-label="Skill revision diff" className="max-h-80 min-w-0 overflow-auto rounded-md border bg-muted/30">
    {groups.map(({ kind, lines }, index) => <pre key={index} className={`min-w-fit px-2 text-xs ${style[kind]}`}>
      {lines.map((line) => prefix[kind] + line).join("\n")}
    </pre>)}
  </div>;
}

type Files = SkillImportPreview["files"];

export function SkillFileChanges({ before, after }: { before: Files; after: Files }) {
  const old = new Map(before.map((file) => [file.path, file.sha256]));
  const latest = new Set(after.map((file) => file.path));
  const changes = [...after.flatMap(({ path, sha256 }) => old.get(path) === sha256 ? [] : [{ path, change: old.has(path) ? "Changed" : "Added" }]),
    ...before.filter(({ path }) => !latest.has(path)).map(({ path }) => ({ path, change: "Removed" }))];
  if (!changes.length) return null;
  return <ul aria-label="Supporting file changes" className="max-h-48 overflow-auto rounded-md border p-2 text-xs">
    {changes.map(({ path, change }) => <li className="break-all" key={path}>{change} · {path}</li>)}
  </ul>;
}

export default function SkillDiff({ skillId, from, to, onConfirm, busy }: {
  skillId: string; from: string; to: string; onConfirm?: () => void; busy?: boolean;
}) {
  const before = useSkillRevision(skillId, from);
  const after = useSkillRevision(skillId, to);
  if (before.isError || after.isError) return <p role="alert" className="text-sm">Could not load the revisions.</p>;
  if (!before.data || !after.data) return <p role="status" className="text-sm">Loading revisions…</p>;
  return <div className="grid gap-2">
    <p className="text-xs text-muted-foreground">r{before.data.number} → r{after.data.number}</p>
    <SkillMarkdownDiff before={before.data.content} after={after.data.content} />
    <SkillFileChanges before={before.data.files} after={after.data.files} />
    {onConfirm && <div><Button size="sm" disabled={busy} onClick={onConfirm}>Confirm update to r{after.data.number}</Button></div>}
  </div>;
}
