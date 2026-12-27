import { useEffect, useId, useState } from "react";
import { SANDBOX_EGRESS_MAX_HOSTS, type SandboxEgress, egressHostProblem } from "@ownbot/contracts";
import { getSandboxEgress, putSandboxEgress, setSandboxWebAccess } from "../../../api/sandbox-egress";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { useDraftState } from "../../account/draft-guard";

/**
 * What the owner typed as an exact host: trimmed, lower-cased, an international name turned into
 * its ASCII (IDNA) form. Null when it is still not an exact host (wildcard, IP, port, path, ...).
 */
export function normalizeHost(raw: string): string | null {
  const text = raw.trim().toLowerCase();
  if (!egressHostProblem(text)) return text;
  // Only a bare name is converted: anything with a scheme, port, path or wildcard stays refused.
  if (/[/:@*?#\[\]\s]/.test(text)) return null;
  try {
    const ascii = new URL(`http://${text}/`).hostname;
    return egressHostProblem(ascii) ? null : ascii;
  } catch {
    return null;
  }
}

/**
 * Bot settings → Sandbox → Network: on/off, the exact hosts the bot's computer
 * may reach through its own proxy, and what of them the operator's ceiling blocks. Nothing is
 * ever added by default; the model cannot change this. Saving bumps the revision, which replaces
 * the bot's proxy at its next command.
 */
export default function SandboxSection({ botId, restricted }: { botId: string; restricted?: boolean | undefined }) {
  const [saved, setSaved] = useState<SandboxEgress>();
  const [enabled, setEnabled] = useState(false);
  const [hosts, setHosts] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const inputId = useId();
  const webAccessHelpId = useId();
  const dirty = saved !== undefined && (enabled !== saved.enabled || hosts.join("\n") !== saved.hosts.join("\n"));
  const clear = useDraftState(dirty, busy);

  const apply = (egress: SandboxEgress) => {
    setSaved(egress);
    setEnabled(egress.enabled);
    setHosts(egress.hosts);
  };
  useEffect(() => {
    let active = true;
    void getSandboxEgress(botId).then((egress) => { if (active) apply(egress); }).catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [botId]);

  function add() {
    const host = normalizeHost(draft);
    if (!host) return setProblem(`"${draft.trim()}" is not an exact host name. Use a name like api.example.com: no wildcard, IP address, port or path.`);
    if (hosts.includes(host)) return setProblem(`${host} is already in the list.`);
    if (hosts.length >= SANDBOX_EGRESS_MAX_HOSTS) return setProblem(`At most ${SANDBOX_EGRESS_MAX_HOSTS} hosts.`);
    setHosts([...hosts, host]);
    setDraft("");
    setProblem(null);
  }

  async function save() {
    setBusy(true);
    setError(false);
    try {
      apply(await putSandboxEgress(botId, { enabled, hosts }));
      clear();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  async function changeWebAccess(webAccess: boolean) {
    setBusy(true);
    setError(false);
    try {
      setSaved(await setSandboxWebAccess(botId, { webAccess }));
    } catch {
      setError(true);
      const latest = await getSandboxEgress(botId).catch(() => undefined);
      if (latest) setSaved(latest);
    } finally {
      setBusy(false);
    }
  }

  if (!saved) return error ? <p role="alert">Could not load the network settings.</p> : <p>Loading network settings…</p>;
  const blocked = new Set(saved.blockedByOperator);
  return <div className="grid gap-4">
    <section aria-label="Network" className="grid gap-3">
      <h3 className="font-medium">Network</h3>
      {!saved.available && <p className="text-sm text-muted-foreground">The sandbox is off on this server. These settings apply once the operator turns it on.</p>}
      {(saved.maySetWebAccess ?? !restricted) && <>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          role="switch"
          checked={saved.webAccess}
          aria-describedby={webAccessHelpId}
          disabled={busy}
          onChange={(event) => void changeWebAccess(event.currentTarget.checked)}
        />
        Web access
      </label>
      <p id={webAccessHelpId} className="text-sm text-muted-foreground">On allows any public internet host. Off allows only provider hosts and the allowed list. LAN, private addresses, and the Docker host are always blocked.</p>
      </>}
      {error && <p role="alert">The network change could not be completed. Try again.</p>}
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={enabled} disabled={busy} onChange={(event) => setEnabled(event.currentTarget.checked)} />Use allowed hosts when Web access is off</label>
      <form className="flex gap-2" aria-label="Add host" onSubmit={(event) => { event.preventDefault(); add(); }}>
        <label htmlFor={inputId} className="sr-only">Host</label>
        <Input id={inputId} value={draft} disabled={busy} placeholder="api.example.com" autoComplete="off" spellCheck={false} maxLength={300} onChange={(event) => { setDraft(event.currentTarget.value); setProblem(null); }} />
        <Button type="submit" variant="outline" disabled={busy || draft.trim() === ""}>Add host</Button>
      </form>
      {problem && <p role="alert" className="text-sm">{problem}</p>}
      {hosts.length === 0 ? <p className="text-sm text-muted-foreground">No additional hosts.</p> : <ul aria-label="Allowed hosts" className="grid gap-1">
        {hosts.map((host) => <li key={host} className="flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-1.5 text-sm">
          <span className="break-all font-mono">{host}{blocked.has(host) && <span className="ml-2 font-sans text-xs text-muted-foreground">blocked by the operator</span>}</span>
          <Button size="sm" variant="ghost" aria-label={`Remove ${host}`} disabled={busy} onClick={() => setHosts(hosts.filter((entry) => entry !== host))}>Remove</Button>
        </li>)}
      </ul>}
      <div className="flex items-center gap-3"><Button disabled={busy || !dirty} onClick={() => void save()}>Save</Button>{dirty && <span className="text-xs text-muted-foreground">Unsaved changes</span>}</div>
    </section>
    <section aria-label="Effective network" className="grid gap-1 rounded-xl border border-border p-3 text-sm">
      <p className="font-medium">Allowed list in restricted mode (revision {saved.revision})</p>
      {saved.effectiveHosts.length === 0 ? <p className="text-muted-foreground">{saved.enabled ? "The operator allows none of these hosts." : "The allowed list is off."}</p> : <ul className="font-mono">{saved.effectiveHosts.map((host) => <li key={host}>{host}</li>)}</ul>}
      {saved.blockedByOperator.length > 0 && <p className="text-muted-foreground">Blocked by the operator: <span className="font-mono">{saved.blockedByOperator.join(", ")}</span></p>}
    </section>
  </div>;
}
