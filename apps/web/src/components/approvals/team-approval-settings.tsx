import { SANDBOX_COMMAND_POLICIES } from "@ownbot/contracts";
import { SANDBOX_COMMAND_LABELS } from "../../lib/governance/describe";
import { useApprovalMutations, useTeamApprovals } from "../../lib/governance/queries";
import { Button } from "../ui/button";
import { SettingsGroup, SettingsRow } from "../ui/settings-rows";
import { Switch } from "../ui/switch";
import { ruleError } from "../../lib/governance/actions";
import { RuleForm, RuleRow } from "./rules";

const SELECT = "h-9 max-w-full rounded-lg border border-input bg-transparent px-2.5 text-sm dark:bg-input/30";

/**
 * Admin → Approvals (OpenBot TeamApprovalSettings): the team-wide controls and the rules that apply
 * to every member's bots. Members read the team rules, locked, in Settings → Approvals.
 */
export default function TeamApprovalSettings() {
  const approvals = useTeamApprovals();
  const { add, update, remove, setTeam } = useApprovalMutations("team");
  if (approvals.isPending) return <p role="status" className="text-sm">Loading…</p>;
  if (approvals.isError) return <div className="grid gap-2"><p role="alert" className="text-sm">Could not load team Approvals.</p><Button variant="outline" onClick={() => void approvals.refetch()}>Try again</Button></div>;
  const { team, teamRules } = approvals.data;
  const busy = update.isPending || remove.isPending;

  return (
    <div className="grid gap-6">
      <SettingsGroup title="Team settings">
        <SettingsRow label="Require auto-review for everyone"
          control={<Switch label="Require auto-review for everyone" checked={team.requireAutoReview} disabled={setTeam.isPending} onChange={(requireAutoReview) => setTeam.mutate({ requireAutoReview })} />} />
        <SettingsRow label="Let members set personal rules"
          control={<Switch label="Let members set personal rules" checked={team.memberRules} disabled={setTeam.isPending} onChange={(memberRules) => setTeam.mutate({ memberRules })} />} />
        <SettingsRow label={<div className="grid gap-0.5"><span>Commands on members' bot computers, at most</span><span className="text-xs text-muted-foreground">A member may choose something stricter, never something looser.</span></div>}
          control={<select aria-label="Commands on members' bot computers, at most" className={SELECT} disabled={setTeam.isPending} value={team.sandboxCommandsCap}
            onChange={(event) => { const value = SANDBOX_COMMAND_POLICIES.find((policy) => policy === event.target.value); if (value) setTeam.mutate({ sandboxCommandsCap: value }); }}>
            {SANDBOX_COMMAND_POLICIES.map((policy) => <option key={policy} value={policy}>{SANDBOX_COMMAND_LABELS[policy]}</option>)}
          </select>} />
      </SettingsGroup>
      {setTeam.isError && <p role="alert" className="text-sm">The setting was not saved. Try again.</p>}

      <section className="grid gap-2">
        <p className="px-1 text-xs text-muted-foreground">These apply to every member's bots, and members cannot change them. The strictest matching rule wins; a tie goes to the team rule.</p>
        <SettingsGroup title="Team rules">
          {teamRules.map((rule) => (
            <RuleRow key={rule.id} rule={rule} locked={false} disabled={busy}
              onChange={(effect) => update.mutate({ ruleId: rule.id, body: { effect } })} onRemove={() => remove.mutate(rule.id)} />
          ))}
          <RuleForm label="Add a team rule" saving={add.isPending} error={ruleError(add.error)} onSave={(body) => add.mutate(body)} />
        </SettingsGroup>
        {(update.isError || remove.isError) && <p role="alert" className="text-sm">The rule was not changed. Try again.</p>}
      </section>
    </div>
  );
}
