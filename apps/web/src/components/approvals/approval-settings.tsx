import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { SANDBOX_COMMAND_POLICIES, effectiveSandboxCommands, type ApprovalRuleRow } from "@ownbot/contracts";
import { adminPath } from "../../app/routes";
import { useMe } from "../../lib/auth/queries";
import { useBotList } from "../../lib/bots/queries";
import { SANDBOX_COMMAND_LABELS } from "../../lib/governance/describe";
import { useApprovalMutations, useApprovals } from "../../lib/governance/queries";
import { Button } from "../ui/button";
import { SettingsGroup, SettingsRow } from "../ui/settings-rows";
import { Switch } from "../ui/switch";
import { ruleError } from "../../lib/governance/actions";
import { RuleForm, RuleRow } from "./rules";
import WaitingForYou from "./waiting";

const SELECT = "h-9 max-w-full rounded-lg border border-input bg-transparent px-2.5 text-sm dark:bg-input/30";

function Described({ title, children }: { title: string; children: ReactNode }) {
  return <div className="grid gap-0.5"><span>{title}</span><span className="text-xs text-muted-foreground">{children}</span></div>;
}

/**
 * Settings → Approvals (OpenBot ApprovalSettings): what waits for the person, whether their bots
 * ask before they change things, and the rules for every bot; team rules show locked.
 */
export default function ApprovalSettings() {
  const approvals = useApprovals();
  const bots = useBotList();
  const me = useMe();
  const { add, update, remove, setPreferences } = useApprovalMutations("personal");
  const botName = (id: string | null) => (id === null ? undefined : bots.data?.find((bot) => bot.id === id)?.name ?? "a bot you cannot open");

  if (approvals.isPending) return <p role="status" className="text-sm">Loading…</p>;
  if (approvals.isError) return <div className="grid gap-2"><p role="alert" className="text-sm">Could not load Approvals.</p><Button variant="outline" onClick={() => void approvals.refetch()}>Try again</Button></div>;
  const { preferences, team, rules, teamRules } = approvals.data;
  const rulesOff = !team.memberRules;
  const capped = effectiveSandboxCommands(preferences.sandboxCommands, team.sandboxCommandsCap);
  const busy = update.isPending || remove.isPending;
  const row = (rule: ApprovalRuleRow, locked: boolean, isTeam = false) => (
    <RuleRow key={rule.id} rule={rule} botName={botName(rule.botId)} locked={locked} team={isTeam} disabled={busy}
      onChange={(effect) => update.mutate({ ruleId: rule.id, body: { effect } })} onRemove={() => remove.mutate(rule.id)} />
  );

  return (
    <div className="grid gap-6">
      <WaitingForYou botName={(id) => botName(id) ?? "A bot"} />
      {(me.data?.role === "admin" || me.data?.role === "owner") && <p className="text-sm text-muted-foreground">Team settings and team rules are in <Link className="underline" to={adminPath("approvals")}>Host administration → Approvals</Link>.</p>}

      <SettingsGroup title="Before a bot acts">
        <SettingsRow label={<Described title="Ask before making changes">Review a bot's changes to websites, connected apps and files before they happen.</Described>}
          control={<Switch label="Ask before making changes" checked={preferences.askBeforeChanges} disabled={setPreferences.isPending} onChange={(askBeforeChanges) => setPreferences.mutate({ askBeforeChanges })} />} />
        <SettingsRow label={<Described title="Auto-review">{team.requireAutoReview ? "Required by your team. " : ""}Before an action that could affect your accounts or share information, a model checks it against what you asked for, your rules and the safety requirements. If it cannot decide, it asks you.</Described>}
          control={<Switch label="Auto-review" checked={team.requireAutoReview || preferences.autoReview} disabled={team.requireAutoReview || setPreferences.isPending} onChange={(autoReview) => setPreferences.mutate({ autoReview })} />} />
        <SettingsRow label={<Described title="Commands on the bot's computer">
          {capped !== preferences.sandboxCommands ? `Your team limits this to "${SANDBOX_COMMAND_LABELS[capped]}". ` : ""}
          A command runs in the bot's own sandbox, never on your machine.
          {!rulesOff && team.sandboxCommandsCap === "allow" && ' An "Always allow" rule you save for a bot overrides "Ask every time" for matching actions on that bot.'}
        </Described>}
          control={<select aria-label="Commands on the bot's computer" className={SELECT} disabled={setPreferences.isPending} value={preferences.sandboxCommands}
            onChange={(event) => { const value = SANDBOX_COMMAND_POLICIES.find((policy) => policy === event.target.value); if (value) setPreferences.mutate({ sandboxCommands: value }); }}>
            {SANDBOX_COMMAND_POLICIES.map((policy) => <option key={policy} value={policy}>{SANDBOX_COMMAND_LABELS[policy]}</option>)}
          </select>} />
      </SettingsGroup>
      {setPreferences.isError && <p role="alert" className="text-sm">The setting was not saved. Try again.</p>}

      <section className="grid gap-2">
        <p className="px-1 text-xs text-muted-foreground">
          The strictest matching rule wins, so an "ask" rule beats an "allow" one. Team rules are locked. Changing a password, security settings and payments are always handed to you.
          {rulesOff ? " Your team has switched personal rules off, so they are kept but do not apply." : ""}
        </p>
        <SettingsGroup title="Rules for every bot">
          {teamRules.length + rules.length === 0 && rulesOff && <p className="px-4 py-3 text-sm text-muted-foreground">No rules saved.</p>}
          {teamRules.map((rule) => row(rule, true, true))}
          {rules.map((rule) => row(rule, rulesOff))}
          {!rulesOff && <RuleForm label="Add a rule" bots={bots.data?.map((bot) => ({ id: bot.id, name: bot.name }))} saving={add.isPending} error={ruleError(add.error)} onSave={(body) => add.mutate(body)} />}
        </SettingsGroup>
        {(update.isError || remove.isError) && <p role="alert" className="text-sm">The rule was not changed. Try again.</p>}
      </section>
    </div>
  );
}
