import { SKILL_LEARNING_MODES, SkillLearningModeSchema, type SkillLearningMode } from "@ownbot/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId } from "react";
import { getSkillLearning, setSkillLearning } from "../../lib/skill-learning/queries";
import { fieldClassName } from "../ui/input";
import { SettingsGroup, SettingsRow } from "../ui/settings-rows";

const labels: Record<SkillLearningMode, string> = { automatic: "Automatic", ask: "Ask first", off: "Off" };
const queryKey = ["host-skill-learning"] as const;

export default function SkillLearningSetting() {
  const id = useId();
  const client = useQueryClient();
  const setting = useQuery({ queryKey, queryFn: getSkillLearning, retry: false });
  const save = useMutation({ mutationFn: setSkillLearning, onSuccess: (value) => client.setQueryData(queryKey, value) });
  return (
    <SettingsGroup title="Agents" label="Agents">
      <SettingsRow label={<label htmlFor={id}>Skill learning</label>}
        control={setting.data ? (
          <select id={id} className={fieldClassName} value={setting.data.mode} disabled={save.isPending}
            onChange={(event) => save.mutate(SkillLearningModeSchema.parse(event.target.value))}>
            {SKILL_LEARNING_MODES.map((mode) => <option key={mode} value={mode}>{labels[mode]}</option>)}
          </select>
        ) : <span role="status">{setting.isError ? "Could not load" : "Loading…"}</span>}
      />
      {save.isError && <p role="alert" className="text-sm">Could not change skill learning.</p>}
    </SettingsGroup>
  );
}
