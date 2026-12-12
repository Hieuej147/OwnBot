import type { ReactNode } from "react";
import { BOT_SKILLS_LIMIT, type SkillSummary } from "@ownbot/contracts";
import { Button } from "../ui/button";
import SkillCompatibilityNote from "./skill-compatibility-note";
import { SkillFilters, useSkillFilters } from "./skill-filters";

interface SkillPickerProps {
  skills: readonly SkillSummary[];
  enabled: ReadonlySet<string>;
  disabled: boolean;
  emptyLabel: string;
  onToggle: (skill: SkillSummary) => void;
  revisionLabel?: (skill: SkillSummary) => string;
  renderDetails?: (skill: SkillSummary) => ReactNode;
}

export default function SkillPicker({ skills, enabled, disabled, emptyLabel, onToggle, revisionLabel, renderDetails }: SkillPickerProps) {
  const filters = useSkillFilters(skills);
  const visible = filters.visible.sort((a, b) => Number(enabled.has(b.id)) - Number(enabled.has(a.id)));
  return <div className="grid min-w-0 gap-3">
    <p className="text-sm text-muted-foreground">{enabled.size} of {BOT_SKILLS_LIMIT} skills enabled</p>
    {skills.length > 0 ? <SkillFilters {...filters} /> : <p className="text-sm text-muted-foreground">{emptyLabel}</p>}
    {skills.length > 0 && visible.length === 0 && <p role="status" className="text-sm text-muted-foreground">No skills match your filters.</p>}
    {visible.length > 0 && <ul aria-label="Bot skills" className="max-h-96 divide-y overflow-y-auto rounded-lg border">
      {visible.map((skill) => {
        const active = enabled.has(skill.id);
        return <li key={skill.id} className="grid min-w-0 gap-2 p-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="grid min-w-0 gap-1">
              <span className="break-words text-sm font-medium">{skill.name}</span>
              <span className="text-xs text-muted-foreground">{skill.readOnly && "Built-in · "}{revisionLabel?.(skill) ?? `Available at r${skill.latestRevisionNumber}`}</span>
            </div>
            <Button type="button" size="sm" variant="outline" disabled={disabled || (!active && enabled.size >= BOT_SKILLS_LIMIT)}
              onClick={() => onToggle(skill)}>{active ? "Disable" : "Enable"}</Button>
          </div>
          <p className="break-words text-sm text-muted-foreground">{skill.description}</p>
          <SkillCompatibilityNote slug={skill.slug} source={skill.catalog?.source} />
          {renderDetails?.(skill)}
        </li>;
      })}
    </ul>}
  </div>;
}
