import { useState } from "react";
import { Link } from "react-router-dom";
import { IconPlus, IconTrash } from "@tabler/icons-react";
import { BOUNDARY_FIELDS, BOUNDARY_PRESETS, type BoundaryDryRunResponse } from "@ownbot/contracts";
import { boundarySaveError, dryRunBoundary } from "../../lib/governance/actions";
import { adminPath, auditUrl } from "../../app/routes";
import { useBoundaries, useBoundaryMutations } from "../../lib/governance/queries";
import { Button } from "../ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui/collapsible";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { Input } from "../ui/input";
import { SettingsGroup, SettingsRow } from "../ui/settings-rows";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";

function DryRunResult({ result }: { result: BoundaryDryRunResponse }) {
  if (result.broken) return <p role="alert" className="text-sm">This expression does not answer true or false: as a rule it would block every action.</p>;
  if (result.checked === 0) return <p role="status" className="text-xs text-muted-foreground">No recorded actions to test against yet. The rule is valid; what it matches will only be known once bots have acted.</p>;
  return (
    <div role="status" className="grid gap-1 text-sm">
      <p className="text-xs text-muted-foreground">{result.wouldRefuse === 0
        ? `Tested against the last ${result.checked} recorded actions: this rule would have blocked none of them. It may still match future actions.`
        : `Tested against the last ${result.checked} recorded actions: this rule would have blocked ${result.wouldRefuse}.`}</p>
      {result.examples.length > 0 && (
        <ul className="list-disc pl-5 text-xs text-muted-foreground">
          {result.examples.map((example) => <li key={example.id}>{example.action} · {new Date(example.createdAt).toLocaleString()}</li>)}
        </ul>
      )}
      <p className="text-xs text-muted-foreground">Commands are never recorded, so a rule about a command matches none of these.</p>
    </div>
  );
}

/** "+ Add rule": a preset, or a name and an expression; "Test first" replays recent actions, saving nothing. */
function AddRule({ existing, onDone }: { existing: readonly string[]; onDone: () => void }) {
  const { add } = useBoundaryMutations();
  const [label, setLabel] = useState("");
  const [expression, setExpression] = useState("");
  const [tested, setTested] = useState<BoundaryDryRunResponse | null>(null);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function test() {
    setTesting(true);
    setError(null);
    try { setTested(await dryRunBoundary(expression)); } catch { setError("Could not test the rule. Try again."); } finally { setTesting(false); }
  }
  function save(next: { label: string; expression: string }) {
    setError(null);
    add.mutate(next, { onSuccess: onDone, onError: (failure) => setError(boundarySaveError(failure)) });
  }

  return (
    <div className="grid gap-4 rounded-xl border border-border p-4">
      <div className="grid gap-2">
        <h4 className="text-sm font-medium">Start from a common rule</h4>
        <ul className="grid gap-2">
          {BOUNDARY_PRESETS.map((preset) => (
            <li key={preset.expression} className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 grow basis-60">
                <p className="text-sm">{preset.label}</p>
                <p className="text-xs text-muted-foreground">{preset.cost}</p>
              </div>
              <Button size="sm" variant="outline" disabled={add.isPending || existing.includes(preset.expression)} onClick={() => save({ label: preset.label, expression: preset.expression })}>
                {existing.includes(preset.expression) ? "Added" : "Add"}
              </Button>
            </li>
          ))}
        </ul>
      </div>
      <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); save({ label, expression }); }}>
        <h4 className="text-sm font-medium">Or write your own</h4>
        <label className="grid gap-1 text-sm">Name<Input value={label} maxLength={200} placeholder="No shell for routines" onChange={(event) => setLabel(event.target.value)} /></label>
        <label className="grid gap-1 text-sm">Bots may never, when
          <Textarea value={expression} maxLength={2000} spellCheck={false} className="font-mono text-xs" placeholder={'initiator.kind == "routine" && tool.name == "run_command"'} onChange={(event) => { setExpression(event.target.value); setTested(null); }} />
        </label>
        <Collapsible>
          <CollapsibleTrigger className="text-xs text-muted-foreground underline">Fields a rule can use</CollapsibleTrigger>
          <CollapsibleContent>
            <dl className="mt-2 grid gap-1 text-xs sm:grid-cols-[max-content_1fr] sm:gap-x-3">
              {BOUNDARY_FIELDS.map((field) => <div key={field.name} className="contents"><dt className="font-mono">{field.name}</dt><dd className="text-muted-foreground">{field.about}</dd></div>)}
              <div className="contents"><dt className="font-mono">contains(a, b), matches(a, re)</dt><dd className="text-muted-foreground">Text tests that ignore case.</dd></div>
            </dl>
          </CollapsibleContent>
        </Collapsible>
        {tested && <DryRunResult result={tested} />}
        {error && <p role="alert" className="text-sm">{error}</p>}
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" disabled={!expression.trim() || testing} onClick={() => void test()}>{testing ? "Testing…" : "Test first"}</Button>
          <Button type="submit" disabled={!label.trim() || !expression.trim() || add.isPending}>Add rule</Button>
          <Button type="button" variant="ghost" onClick={onDone}>Cancel</Button>
        </div>
      </form>
    </div>
  );
}

/**
 * Admin → Boundaries (OpenBot): what bots may never do in this deployment, Trial mode, and how the
 * rules apply. Checked before Approvals; a broken rule blocks everything until it is fixed.
 */
export default function BoundariesSection() {
  const boundaries = useBoundaries();
  const { setMode, remove } = useBoundaryMutations();
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<{ id: string; label: string } | null>(null);

  if (boundaries.isPending) return <p role="status" className="text-sm">Loading…</p>;
  if (boundaries.isError) return <div className="grid gap-2"><p role="alert" className="text-sm">Could not load Boundaries.</p><Button variant="outline" onClick={() => void boundaries.refetch()}>Try again</Button></div>;
  const { mode, rules } = boundaries.data;

  return (
    <div className="grid gap-6">
      <SettingsGroup title="Bots may never" action={!adding && <Button size="sm" variant="outline" onClick={() => setAdding(true)}><IconPlus aria-hidden="true" className="size-4" />Add rule</Button>}>
        {rules.length === 0 ? (
          <div className="px-4 py-8 text-center">
            <p className="text-sm font-medium">No rules yet</p>
            <p className="text-sm text-muted-foreground">Bots can do anything their own permissions allow.</p>
          </div>
        ) : rules.map((rule) => (
          <SettingsRow key={rule.id} label={<div className="grid gap-0.5"><span>{rule.label}</span><code className="break-all text-xs text-muted-foreground">{rule.expression}</code></div>}
            control={<Button size="sm" variant="ghost" aria-label={`Remove ${rule.label}`} onClick={() => setRemoving({ id: rule.id, label: rule.label })}><IconTrash aria-hidden="true" className="size-4" /></Button>} />
        ))}
      </SettingsGroup>
      {adding && <AddRule existing={rules.map((rule) => rule.expression)} onDone={() => setAdding(false)} />}

      <SettingsGroup title="How rules apply">
        <SettingsRow label={<div className="grid gap-0.5"><span>Trial mode</span><span className="text-xs text-muted-foreground">Record what the rules would block, and let it happen. Use it to try a rule on real work first.</span></div>}
          control={<Switch label="Trial mode" checked={mode === "trial"} disabled={setMode.isPending} onChange={(on) => setMode.mutate(on ? "trial" : "enforce")} />} />
        <SettingsRow label={<div className="grid gap-0.5"><span>Stopped actions</span><span className="text-xs text-muted-foreground">Every blocked action is in the audit trail, with the rule that blocked it.</span></div>}
          control={<Link className="text-sm underline" to={auditUrl({ view: mode === "trial" ? "trial" : "blocked" }, "everyone")}>{mode === "trial" ? "Trial matches" : "Audit → Blocked"}</Link>} />
        <SettingsRow label={<div className="grid gap-0.5"><span>Everything else</span><span className="text-xs text-muted-foreground">Allowed, unless Approvals asks first or hands it to the person.</span></div>}
          control={<Link className="text-sm underline" to={adminPath("approvals")}>Approvals</Link>} />
      </SettingsGroup>
      {setMode.isError && <p role="alert" className="text-sm">Trial mode was not changed. Try again.</p>}
      <p className="text-xs text-muted-foreground">Changes apply to the next action any bot takes, and are kept: a restart comes back up with what is here.</p>

      {removing && (
        <ConfirmDialog
          title={`Remove “${removing.label}”?`}
          description="Bots may then do what it blocked, unless another rule or Approvals stops them."
          confirmLabel="Remove rule"
          busy={remove.isPending}
          error={remove.isError ? "The rule was not removed. Try again." : null}
          onConfirm={() => remove.mutate(removing.id, { onSuccess: () => setRemoving(null) })}
          onCancel={() => { remove.reset(); setRemoving(null); }}
        />
      )}
    </div>
  );
}
