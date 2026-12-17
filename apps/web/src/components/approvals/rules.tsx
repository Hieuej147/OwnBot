import { useId, useState } from "react";
import { IconLock, IconTrash } from "@tabler/icons-react";
import { ACTION_INTENTS, POLICY_EFFECTS, RUN_AGENT_TOOL, stepLabel, type ActionIntent, type ApprovalRuleRow, type CreateApprovalRuleBody, type PolicyEffect, type PolicyRuleMatch } from "@ownbot/contracts";
import { EFFECT_LABELS } from "../../lib/governance/describe";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

const SELECT = "h-9 max-w-full rounded-lg border border-input bg-transparent px-2.5 text-sm dark:bg-input/30";

/** What a rule matches, in words: its tools first, the rest beneath. */
export function describeMatch(match: PolicyRuleMatch, botName?: string): { title: string; detail: string } {
  const title = match.providerTool
    ? stepLabel(RUN_AGENT_TOOL, match.providerTool)
    : match.tools?.join(", ") ?? "Any tool";
  const detail = [
    match.intents ? `${match.intents.join(" or ")} actions` : "",
    match.hosts ? `on ${match.hosts.join(", ")}` : "",
    match.servers ? `MCP ${match.servers.join(", ")}` : "",
    match.composioToolkits ? `${match.composioToolkits.join(", ")}` : "",
    match.apiKey ? `${match.apiKey.name} at ${match.apiKey.origin}` : "",
    match.initiators ? `started by ${match.initiators.join(" or ")}` : "",
    botName ? `for ${botName}` : "every bot",
  ].filter(Boolean).join(" · ");
  return { title, detail };
}

/** One rule: what it matches, and its behaviour (a team rule is locked for members). */
export function RuleRow({ rule, botName, locked, team, disabled, onChange, onRemove }: {
  rule: ApprovalRuleRow;
  botName?: string;
  locked: boolean;
  team?: boolean;
  disabled: boolean;
  onChange: (effect: PolicyEffect) => void;
  onRemove: () => void;
}) {
  const { title, detail } = describeMatch(rule.match, botName);
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
      <div className="min-w-0 grow basis-56">
        <p className="break-words text-sm">{rule.label || title}</p>
        <p className="break-words text-xs text-muted-foreground">{rule.label ? `${title} · ${detail}` : detail}</p>
      </div>
      {locked ? (
        <span className="flex items-center gap-1 text-sm text-muted-foreground"><IconLock aria-hidden="true" className="size-4" />{EFFECT_LABELS[rule.effect]}{team ? " (team rule)" : ""}</span>
      ) : (
        <div className="flex items-center gap-2">
          <select aria-label={`Behaviour for ${rule.label || title}`} className={SELECT} disabled={disabled} value={rule.effect}
            onChange={(event) => { const effect = POLICY_EFFECTS.find((value) => value === event.target.value); if (effect) onChange(effect); }}>
            {POLICY_EFFECTS.map((effect) => <option key={effect} value={effect}>{EFFECT_LABELS[effect]}</option>)}
          </select>
          <Button size="sm" variant="ghost" disabled={disabled} aria-label={`Remove ${rule.label || title}`} onClick={onRemove}><IconTrash aria-hidden="true" className="size-4" /></Button>
        </div>
      )}
    </div>
  );
}

const list = (text: string) => text.split(",").map((item) => item.trim()).filter(Boolean);

/**
 * "Add a rule": which tools, which kind of action, which host, which bot, and what to do. Empty
 * fields match anything; the server checks the match strictly and refuses what could never match.
 */
export function RuleForm({ label, bots, saving, error, onSave }: {
  label: string;
  /** Offered for a rule about one bot; absent, the rule is for every bot. */
  bots?: readonly { id: string; name: string }[];
  saving: boolean;
  error: string | null;
  onSave: (body: CreateApprovalRuleBody) => void;
}) {
  const id = useId();
  const [tools, setTools] = useState("");
  const [intent, setIntent] = useState<ActionIntent | "">("");
  const [hosts, setHosts] = useState("");
  const [botId, setBotId] = useState("");
  const [effect, setEffect] = useState<PolicyEffect>("ask");
  const [name, setName] = useState("");

  function submit() {
    const match: PolicyRuleMatch = {
      ...(list(tools).length > 0 ? { tools: list(tools) } : {}),
      ...(intent ? { intents: [intent] } : {}),
      ...(list(hosts).length > 0 ? { hosts: list(hosts).map((host) => host.toLowerCase()) } : {}),
    };
    onSave({ label: name.trim(), effect, match, botId: botId || null });
  }

  return (
    <form className="grid gap-3 px-4 py-3" aria-labelledby={`${id}-title`} onSubmit={(event) => { event.preventDefault(); submit(); }}>
      <p id={`${id}-title`} className="text-sm font-medium">{label}</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1 text-sm">Tool<Input value={tools} placeholder="Empty for any tool, or fetch_url, write_file" onChange={(event) => setTools(event.target.value)} /></label>
        <label className="grid gap-1 text-sm">Kind of action
          <select className={SELECT} value={intent} onChange={(event) => setIntent(ACTION_INTENTS.find((value) => value === event.target.value) ?? "")}>
            <option value="">Any</option>{ACTION_INTENTS.map((value) => <option key={value} value={value}>{value}</option>)}
          </select>
        </label>
        <label className="grid gap-1 text-sm">Site<Input value={hosts} placeholder="Empty for any, or example.com" onChange={(event) => setHosts(event.target.value)} /></label>
        {bots && (
          <label className="grid gap-1 text-sm">Bot
            <select className={SELECT} value={botId} onChange={(event) => setBotId(event.target.value)}>
              <option value="">Every bot</option>{bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
            </select>
          </label>
        )}
        <label className="grid gap-1 text-sm">When it matches
          <select className={SELECT} value={effect} onChange={(event) => setEffect(POLICY_EFFECTS.find((value) => value === event.target.value) ?? "ask")}>
            {POLICY_EFFECTS.map((value) => <option key={value} value={value}>{EFFECT_LABELS[value]}</option>)}
          </select>
        </label>
        <label className="grid gap-1 text-sm">Name (optional)<Input value={name} maxLength={200} onChange={(event) => setName(event.target.value)} /></label>
      </div>
      {error && <p role="alert" className="text-sm">{error}</p>}
      <div><Button type="submit" size="sm" disabled={saving}>Add rule</Button></div>
    </form>
  );
}
