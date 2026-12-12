import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { settingsPath } from "../../../app/routes";
import type { Bot } from "../../../lib/bots/types";
import { pinBotSkill, setBotSkill, skillErrorText, skillQueries, useBotSkills, useSkills } from "../../../lib/skills";
import SkillDiff from "../../skills/skill-diff";
import SkillPicker from "../../skills/skill-picker";
import { Button } from "../../ui/button";

export default function SkillsSection({ bot }: { bot: Bot }) {
  const library = useSkills();
  const bindings = useBotSkills(bot.id);
  const cache = useQueryClient();
  const [preview, setPreview] = useState<{ skillId: string; from: string; to: string }>();
  const change = useMutation({
    mutationFn: (save: () => Promise<void>) => save(),
    onSuccess: async () => {
      setPreview(undefined);
      await cache.invalidateQueries({ queryKey: [...skillQueries, "bot", bot.id] });
    },
  });
  const locked = change.isPending;
  const bySkill = new Map(bindings.data?.skills.map((row) => [row.skill.id, row]));
  const enabled = new Set(bindings.data?.skills.filter((row) => row.enabled).map((row) => row.skill.id));
  return <section aria-label="Skills" className="grid min-w-0 gap-4">
    <p role="note" className="rounded-lg border bg-muted/40 p-3 text-sm">People chatting with this bot through Slack or Microsoft Teams can see the content of its enabled skills.</p>
    <Link to={settingsPath("skills")} className="w-fit text-sm font-medium text-primary underline">Manage skill library</Link>
    {(library.isError || bindings.isError) && <p role="alert" className="text-sm">Could not load skills. <Button variant="link" onClick={() => { void library.refetch(); void bindings.refetch(); }}>Try again</Button></p>}
    {(library.isPending || bindings.isPending) && <p role="status" className="text-sm">Loading skills…</p>}
    {change.isError && <p role="alert" className="text-sm text-destructive">{skillErrorText(change.error)}</p>}
    {library.data && bindings.data && <SkillPicker skills={library.data.skills} enabled={enabled} disabled={locked}
      emptyLabel="Add a skill to your library to enable it here."
      onToggle={(skill) => change.mutate(() => setBotSkill(bot.id, skill.id, {
        enabled: !enabled.has(skill.id), ...(bySkill.has(skill.id) ? {} : { revisionId: skill.latestRevisionId }),
      }))}
      revisionLabel={(skill) => {
        const row = bySkill.get(skill.id);
        return row ? `Pinned at r${row.revisionNumber}` : `Available at r${skill.latestRevisionNumber}`;
      }}
      renderDetails={(skill) => {
        const row = bySkill.get(skill.id);
        if (!row || row.revisionId === skill.latestRevisionId) return null;
        if (preview?.skillId === skill.id && row.revisionId === preview.from) return <div className="grid gap-2">
          <SkillDiff skillId={skill.id} from={preview.from} to={preview.to} busy={locked}
            onConfirm={() => change.mutate(() => pinBotSkill(bot.id, skill.id, preview.to))} />
          <div><Button size="sm" variant="ghost" disabled={locked} onClick={() => setPreview(undefined)}>Cancel update</Button></div>
        </div>;
        return <div><Button size="sm" variant="secondary" disabled={locked}
          onClick={() => setPreview({ skillId: skill.id, from: row.revisionId, to: skill.latestRevisionId })}>Update to r{skill.latestRevisionNumber}</Button></div>;
      }} />}
  </section>;
}
