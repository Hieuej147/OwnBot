import { IconLock } from "@tabler/icons-react";
import { PolicyRuleMatchSchema, RUN_AGENT_TOOL, stepLabel, type AllowRule, type PolicyEffect } from "@ownbot/contracts";
import { EFFECT_LABELS as effects } from "../../../lib/governance/describe";
import { usePermissions } from "../../../lib/bots/use-permissions";
import { Button } from "../../ui/button";
import { Switch } from "../../ui/switch";

function describeMatch(match: unknown) {
  const parsed = PolicyRuleMatchSchema.safeParse(match);
  if (!parsed.success) return { title: "Invalid rule", details: [], summary: "Invalid rule" };
  const value = parsed.data;
  const title = value.providerTool ? stepLabel(RUN_AGENT_TOOL, value.providerTool) : value.tools?.join(", ") ?? "All tools";
  const details = [
    ["Hosts", value.hosts],
    ["MCP servers", value.servers],
    ["Toolkits", value.composioToolkits],
    ["Initiators", value.initiators],
    ["Intents", value.intents],
  ].flatMap(([label, values]) => Array.isArray(values) ? [`${label}: ${values.join(", ")}`] : []);
  if (value.apiKey) details.push(`API key ${value.apiKey.name} at ${value.apiKey.origin}`);
  return { title, details, summary: [title, ...details].join(" · ") };
}

function RuleDetails({ rule, inherited, effect = "allow" }: { rule: AllowRule; inherited?: boolean; effect?: PolicyEffect }) {
  const match = describeMatch(rule.match);
  return <div className="min-w-0 flex-1">
    <p className="break-words text-sm font-medium">{match.title}</p>
    <p className="text-sm text-muted-foreground">{effects[effect]} · {inherited ? "All your bots · Inherited · Read-only here" : "This bot · Can revoke"}</p>
    {match.details.map((detail) => <p key={detail} className="break-all text-sm text-muted-foreground">{detail}</p>)}
    {match.title !== "Invalid rule" && <p className="text-xs text-muted-foreground">{match.details.length ? "All listed conditions must match; any value within a condition can match." : "No other conditions."}</p>}
    <time className="text-xs text-muted-foreground" dateTime={rule.createdAt}>Added {new Date(rule.createdAt).toLocaleString()}</time>
  </div>;
}

export default function PermissionsSection({ botId }: { botId: string }) {
  const { rules, revoke, commands } = usePermissions(botId);
  if (rules.isPending) return <p role="status" className="text-sm">Loading permissions…</p>;
  if (!rules.data) return <div className="grid gap-3"><p role="alert" className="text-sm">Could not load permissions.</p><Button variant="outline" onClick={() => void rules.refetch()}>Try again</Button></div>;
  const commandRules = rules.data.rules.flatMap((rule) => {
    const match = PolicyRuleMatchSchema.safeParse(rule.match);
    return match.success && Object.keys(match.data).length === 1 &&
      match.data.tools?.length === 1 && match.data.tools[0] === "run_command" ? [rule.id] : [];
  });
  const busy = revoke.isPending || commands.isPending || rules.isFetching;
  return <div className="grid gap-6">
    <section aria-label="Shell command permission" className="grid gap-2">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-semibold">Always allow shell commands</h3>
        <Switch label="Always allow shell commands" checked={commandRules.length > 0} disabled={busy || rules.isError}
          onChange={() => commands.mutate(commandRules)} />
      </div>
      <p className="text-sm text-muted-foreground">
        Save an Always allow rule for shell commands on this bot, including Codex and Claude. Installed packages run their own code in this bot’s computer. Your command setting, team limits, and stricter rules still apply.
      </p>
      {commands.isError && <p role="alert" className="text-sm">Could not update the shell command permission. Try again or reload permissions.</p>}
    </section>
    <div className="flex flex-wrap items-center gap-3">
      <Button variant="outline" disabled={busy} onClick={() => void rules.refetch()}>Reload permissions</Button>
      {rules.isFetching && <p role="status" className="text-sm">Refreshing permissions…</p>}
      {rules.isError && <p role="alert" className="text-sm">Could not refresh permissions. Showing the last loaded rules; reload to confirm.</p>}
    </div>
    <section aria-label="Always allow" className="grid gap-3"><h3 className="text-sm font-semibold">Always allow</h3>
      <p className="text-sm text-muted-foreground">Permissions saved for this bot. Revoking restores the remaining policy; it may ask, allow or block. A matching block still wins.</p>
      {revoke.isError && <p role="alert" className="text-sm">Could not revoke the rule. Try again or reload permissions.</p>}
      {revoke.isPending && <p role="status" className="text-sm">Revoking permission and refreshing rules…</p>}
      {rules.data.rules.length === 0 && <p className="text-sm text-muted-foreground">No always-allow rules for this bot.</p>}
      <ul className="grid gap-2">{rules.data.rules.map((rule) => <li key={rule.id} className="flex min-w-0 flex-wrap items-center gap-3 rounded-xl border border-border p-3">
        <RuleDetails rule={rule} />
        <Button variant="outline" size="sm" disabled={busy || rules.isError} onClick={() => revoke.mutate(rule.id)} aria-label={`Revoke ${describeMatch(rule.match).summary}`}>Revoke</Button>
      </li>)}</ul>
    </section>
    <section aria-label="Global defaults" className="grid gap-3"><h3 className="text-sm font-semibold">Global defaults</h3>
      <p className="text-sm text-muted-foreground">Inherited rules for all your bots. Read-only on this page.</p>
      {rules.data.globalRules.length === 0 && <p className="text-sm text-muted-foreground">No inherited rules for all your bots.</p>}
      <ul className="grid gap-2">{rules.data.globalRules.map((rule) => <li key={rule.id} className="flex min-w-0 items-start gap-3 rounded-xl border border-border p-3">
        <IconLock aria-label="Locked" className="mt-1 size-4 shrink-0" /><RuleDetails rule={rule} inherited effect={rule.effect} />
      </li>)}</ul>
    </section>
  </div>;
}
