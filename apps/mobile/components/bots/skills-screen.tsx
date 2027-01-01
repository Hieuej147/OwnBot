import { skillProblem } from "@ownbot/client-core";
import type { BotOverview, SkillSummary } from "@ownbot/contracts";
import { useRouter } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { Text } from "../shared/text";
import { HostResponseError } from "../../lib/api/json";
import { useAction } from "../../lib/api/use-action";
import { useSession } from "../../lib/session/session";
import { setBotSkill } from "../../lib/settings/api";
import { useBotSkills } from "../../lib/settings/queries";
import { ScreenHeader } from "../inbox/screen-header";
import { TextField, ToggleField } from "../shared/form";
import { Failure, ListBody } from "../shared/list-screen";
import { BotScreen } from "./bot-screen";

export function BotSkillsScreen() {
  return <BotScreen title="Skills">{(bot) => <Skills bot={bot} />}</BotScreen>;
}

function Skills({ bot }: { bot: BotOverview }) {
  const router = useRouter();
  const { request } = useSession();
  const query = useBotSkills(bot.id);
  const [search, setSearch] = useState("");
  const { busy, error, run } = useAction((cause) => cause instanceof HostResponseError ? skillProblem(cause.code, cause.reason) : skillProblem(undefined, undefined));
  return <>
    <ScreenHeader title="Skills" back={() => router.back()} />
    <ListBody query={query} failure="Could not load the skills.">{({ skills, bindings }) => {
      const bound = new Map(bindings.map((row) => [row.skill.id, row]));
      const wanted = search.trim().toLowerCase();
      const shown = skills.filter(({ name, description }) => !wanted || name.includes(wanted) || description.toLowerCase().includes(wanted))
        .sort((a, b) => Number(!!bound.get(b.id)?.enabled) - Number(!!bound.get(a.id)?.enabled) || a.name.localeCompare(b.name));
      const toggle = (skill: SkillSummary, enabled: boolean) => { void run(async () => {
        // A first use pins the newest revision. Later revisions wait until someone reviews them.
        await setBotSkill(request, bot.id, skill.id, { enabled, ...(bound.has(skill.id) ? {} : { revisionId: skill.latestRevisionId }) });
        await query.refetch();
      }); };
      return <>
        <Text className="text-muted-foreground">Instructions this bot can open when a task needs them. Add and edit skills on the web.</Text>
        <TextField label="Search skills" value={search} onChangeText={setSearch} autoCapitalize="none" autoCorrect={false} />
        <Failure text={error} />
        {!shown.length && <Text className="text-muted-foreground">{wanted ? "No skills match your search." : "The library has no skills yet."}</Text>}
        <View className="gap-2">{shown.map((skill) => {
          const row = bound.get(skill.id);
          const outdated = row && row.revisionId !== skill.latestRevisionId;
          return <View key={skill.id} className="rounded-xl bg-card px-4 py-2">
            <ToggleField label={skill.name} note={`${skill.description}${outdated ? `\nUses revision ${row.revisionNumber}. Review revision ${skill.latestRevisionNumber} on the web.` : ""}`}
              testID={`skill-${skill.slug}`} value={!!row?.enabled} disabled={busy} onChange={(enabled) => toggle(skill, enabled)} />
          </View>;
        })}</View>
      </>;
    }}</ListBody>
  </>;
}
