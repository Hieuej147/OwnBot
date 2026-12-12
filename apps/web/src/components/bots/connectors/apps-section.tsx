import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CONNECTOR_NAMES, type BotConnectionGrant, type ConnectCheck, type Connection, type ConnectorId } from "@ownbot/contracts";
import { beginConnect, checkConnect, connectionCatalog, connectionGrants, connectionTools, connectionsConfig, listConnections, putConnectionGrant, removeConnectionGrant, revokeConnection } from "../../../api/connections";
import { IconChevronDown, IconChevronLeft, IconChevronUp } from "@tabler/icons-react";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { connectorErrorMessage } from "../../../lib/bots/connector-text";
import { useDraftState } from "../../account/draft-guard";

type Scope = "all" | "grants" | "accounts";
/** One app of one managed connector: the key of a tile, a pending flow, a note. */
type AppRef = { connectorId: ConnectorId; app: string };
const keyOf = (ref: AppRef) => `${ref.connectorId}:${ref.app}`;

export const CONNECTIONS_KEY = ["connections"] as const;
export const CONNECTION_GRANTS_KEY = ["connection-grants"] as const;

function Grant({ botId, connection, grant, changed }: { botId: string; connection: Connection; grant: BotConnectionGrant | undefined; changed: () => Promise<void> }) {
  const [picking, setPicking] = useState(grant !== undefined && !grant.allowAllTools);
  const [picked, setPicked] = useState(() => new Set(grant?.allowedTools ?? []));
  const [tools, setTools] = useState<Awaited<ReturnType<typeof connectionTools>>["tools"] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useDraftState(!!grant && picking && (grant.allowAllTools || picked.size !== grant.allowedTools.length || grant.allowedTools.some((tool) => !picked.has(tool))), busy);
  useEffect(() => { setPicking(grant !== undefined && !grant.allowAllTools); setPicked(new Set(grant?.allowedTools ?? [])); }, [grant]);
  async function run(work: () => Promise<void>) { setBusy(true); setError(null); try { await work(); } catch (error) { setError(connectorErrorMessage(error)); } finally { setBusy(false); } }
  const save = async (allowAllTools: boolean, allowedTools: string[]) => { await putConnectionGrant(botId, connection.id, { allowAllTools, allowedTools }); await changed(); };
  return <div className="grid gap-2">
    <label><input type="checkbox" disabled={busy} checked={!!grant} onChange={(event) => { const checked = event.target.checked; void run(async () => { if (checked) await save(true, []); else { await removeConnectionGrant(botId, connection.id); await changed(); } }); }} /> Use {connection.app}</label>
    {grant && <fieldset disabled={busy} className="grid gap-2"><legend className="sr-only">Tools of {connection.app}</legend>
      <label><input type="radio" name={`connection-${connection.id}`} checked={!picking} onChange={() => void run(async () => { await save(true, []); setPicking(false); })} /> All tools</label>
      <label><input type="radio" name={`connection-${connection.id}`} checked={picking} onChange={() => setPicking(true)} /> Pick tools</label>
      {picking && <div className="grid gap-2">
        <Button type="button" size="sm" variant="outline" onClick={() => void run(async () => { setTools(null); setTools((await connectionTools(connection.id)).tools); })}>List tools</Button>
        {tools && [...new Set([...tools.map((tool) => tool.slug), ...picked])].sort().map((slug) => <label key={slug}><input type="checkbox" checked={picked.has(slug)} onChange={(event) => { const next = new Set(picked); if (event.target.checked) next.add(slug); else next.delete(slug); setPicked(next); }} /> {slug}{tools.find((tool) => tool.slug === slug)?.readOnly ? " (read-only)" : ""}</label>)}
        <Button type="button" size="sm" disabled={!tools} onClick={() => void run(() => save(false, [...picked]))}>Save tools</Button>
      </div>}
    </fieldset>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

/** What a check found, in words; "connected" shows as the app's status instead. */
const checkNote = (status: Exclude<ConnectCheck["status"], "connected">, connector: string): string => ({
  not_yet: `Not connected yet. Finish in the ${connector} tab, then check again.`,
  ambiguous: "More than one new account was found, so none was linked. Connect again and finish once.",
  no_pending: "This connect expired or was already used. Connect again.",
})[status];

function EnabledApps({ botId, local, scope }: { botId?: string; local: boolean; scope: Scope }) {
  const client = useQueryClient();
  const connections = useQuery({ queryKey: CONNECTIONS_KEY, queryFn: listConnections, refetchOnWindowFocus: true });
  const grants = useQuery({ queryKey: [...CONNECTION_GRANTS_KEY, botId], queryFn: () => connectionGrants(botId!), enabled: local && !!botId && scope !== "accounts" });
  const catalog = useQuery({ queryKey: ["connection-catalog"], queryFn: connectionCatalog, staleTime: 60 * 60 * 1000, retry: false });
  const [pending, setPending] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<AppRef | null>(null);
  useDraftState(false, busy !== null);
  const checking = useRef(false);
  const refresh = async () => { await Promise.all([client.invalidateQueries({ queryKey: CONNECTIONS_KEY }), client.invalidateQueries({ queryKey: CONNECTION_GRANTS_KEY })]); };
  const connectorOf = (connectorId: ConnectorId) => connections.data?.connectors.find((item) => item.id === connectorId);
  const reconcileOf = (connectorId: ConnectorId) => connectorOf(connectorId)?.connectMode === "reconcile";
  const activeOf = (ref: AppRef) => connections.data?.connections.find((item) => item.connectorId === ref.connectorId && item.app === ref.app && item.status === "active");
  const isWaiting = (ref: AppRef) => !activeOf(ref) && (!!connectorOf(ref.connectorId)?.pending.includes(ref.app) || (pending[keyOf(ref)] !== undefined && Date.parse(pending[keyOf(ref)]!) > Date.now()));
  /** Reconcile: asks the server to link what the connector made for these apps, one at a time; never twice at once. */
  const check = async (refs: readonly AppRef[]) => {
    if (checking.current || refs.length === 0) return;
    checking.current = true;
    try {
      for (const ref of refs) {
        const result = await checkConnect(ref);
        setNotes((current) => {
          const next = { ...current };
          if (result.status === "connected") delete next[keyOf(ref)];
          else next[keyOf(ref)] = checkNote(result.status, CONNECTOR_NAMES[ref.connectorId]);
          return next;
        });
      }
    } finally {
      checking.current = false;
      await refresh();
    }
  };
  const apps: AppRef[] = connections.data ? connections.data.connectors.flatMap((connector) => connector.apps.map((app) => ({ connectorId: connector.id, app }))) : [];
  const waitingApps = () => apps.filter((ref) => reconcileOf(ref.connectorId) && isWaiting(ref) && !!connectorOf(ref.connectorId)?.pending.includes(ref.app));
  const onFocus = useRef<() => void>(() => undefined);
  // Coming back from the connector's tab: verifier only refreshes; reconcile checks what is waiting.
  onFocus.current = () => {
    const waiting = scope !== "grants" ? waitingApps() : [];
    if (waiting.length > 0) void check(waiting).catch((error) => setError(connectorErrorMessage(error)));
    else void client.invalidateQueries({ queryKey: CONNECTIONS_KEY });
  };
  useEffect(() => { const focus = () => onFocus.current(); window.addEventListener("focus", focus); return () => window.removeEventListener("focus", focus); }, []);
  async function run(key: string, work: () => Promise<void>) { setBusy(key); setError(null); try { await work(); } catch (error) { setError(connectorErrorMessage(error)); } finally { setBusy(null); } }
  const info = (ref: AppRef) => catalog.data?.find((item) => item.connectorId === ref.connectorId && item.slug === ref.app) ?? { slug: ref.app, name: ref.app, logo: null };
  const connect = (ref: AppRef) => {
    const tab = window.open("", "_blank");
    if (!tab) { setError("Allow pop-ups to connect this app."); return; }
    void run(keyOf(ref), async () => {
      try {
        const result = await beginConnect(ref);
        setPending((current) => ({ ...current, [keyOf(ref)]: result.expiresAt }));
        setNotes(({ [keyOf(ref)]: _cleared, ...rest }) => rest);
        tab.opener = null; tab.location.href = result.url;
      } catch (cause) { tab.close(); throw cause; }
    });
  };
  const remove = (ref: AppRef, connection: Connection) => {
    const key = keyOf(ref);
    if (confirm !== key) { setConfirm(key); return; }
    void run(key, async () => {
      try { await revokeConnection(connection.id); } finally { await refresh(); }
      setConfirm(null); setOpen(null);
      setPending((current) => { const next = { ...current }; delete next[key]; return next; });
      await refresh();
    });
  };
  const needle = query.trim().toLowerCase();
  const visible = apps.filter((ref) => !needle || ref.app.includes(needle) || info(ref).name.toLowerCase().includes(needle));
  const detail = open ? activeOf(open) : undefined;
  return <section aria-label="Apps" className="grid gap-3">
    {connections.isError ? <p role="alert">Could not load connections.</p> : !connections.data ? <p role="status">Loading connections…</p> : open && detail ? <div data-testid="connection-detail" className="grid gap-4">
      <div className="flex items-center gap-2">
        <Button type="button" size="sm" variant="ghost" aria-label="Back to apps" onClick={() => { setOpen(null); setConfirm(null); }}><IconChevronLeft className="size-4" /></Button>
        <AppIcon item={info(open)} /><span className="min-w-0 flex-1 truncate text-base font-medium">{info(open).name}</span>
        {scope !== "grants" && <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => remove(open, detail)}>{confirm === keyOf(open) ? "Confirm remove" : "Remove"}</Button>}
      </div>
      <div className="grid gap-1 rounded-xl border border-border p-3"><p className="text-sm font-medium">Account</p><p className="text-xs text-muted-foreground">Connected {new Date(detail.createdAt).toLocaleDateString()} through {CONNECTOR_NAMES[detail.connectorId]}.</p></div>
      {scope !== "accounts" && botId && local && (grants.isError ? <p role="alert">Could not load this bot's app access.</p> : !grants.data ? <p role="status">Loading this bot's app access…</p> : <div className="rounded-xl border border-border p-3"><Grant botId={botId} connection={detail} grant={grants.data.find((item) => item.connectionId === detail.id)} changed={refresh} /></div>)}
      <ToolList connectionId={detail.id} />
    </div> : <>
      <div className="flex gap-2"><Input aria-label="Search apps" placeholder="Search apps" value={query} onChange={(event) => setQuery(event.target.value)} /><Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void run("refresh", refresh)}>Refresh status</Button></div>
      {visible.length === 0 && <p className="text-sm text-muted-foreground">{apps.length === 0 ? "No apps are enabled on this server." : "No apps match your search."}</p>}
      <ul className="grid gap-2 sm:grid-cols-2">{visible.map((ref) => {
        const connection = activeOf(ref); const waiting = isWaiting(ref); const item = info(ref); const key = keyOf(ref);
        const status = connection ? "Connected" : waiting ? "Pending" : "Not connected";
        return <li key={key} data-app={ref.app} data-connector={ref.connectorId} data-status={status} className="grid gap-1 rounded-xl px-2.5 py-2 hover:bg-accent/40">
          <div className="flex min-w-0 items-center gap-3">
            <AppIcon item={item} />
            <div className="min-w-0 flex-1"><div className="truncate text-sm font-medium">{item.name}</div><div className="truncate text-xs text-muted-foreground">{status}</div></div>
            {connection ? <Button type="button" size="sm" variant="outline" className="rounded-full" aria-label={`Open ${item.name}`} onClick={() => { setOpen(ref); setConfirm(null); }}>Added</Button>
              : scope === "grants" ? null
              : reconcileOf(ref.connectorId) && waiting ? <Button type="button" size="sm" variant="outline" className="rounded-full" disabled={busy !== null} onClick={() => void run(key, () => check([ref]))}>Check connection</Button>
              : <Button type="button" size="sm" variant="outline" className="rounded-full" disabled={busy !== null} aria-label={`Add ${item.name}`} onClick={() => connect(ref)}>{waiting ? "Add again" : "Add"}</Button>}
          </div>
          {!connection && notes[key] && <p role="status" className="text-xs">{notes[key]}</p>}
        </li>;
      })}</ul>
      {scope === "grants" && <p className="text-xs text-muted-foreground">Open an added app to choose what this bot may use. Add apps in account Connections.</p>}
    </>}
    {busy && <p role="status">Working…</p>}{error && <p role="alert">{error}</p>}
    {scope !== "accounts" && !local && <p>External agents bring their own tools.</p>}
  </section>;
}

/** The app's logo from the connector's catalog, or its first letter (rakazo renderCatalogTile). */
function AppIcon({ item }: { item: { name: string; logo: string | null } }) {
  return item.logo ? <img src={item.logo} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" className="size-9 shrink-0 rounded-xl bg-accent object-contain p-1" />
    : <span aria-hidden className="grid size-9 shrink-0 place-items-center rounded-xl bg-accent text-sm font-semibold uppercase">{item.name.slice(0, 1)}</span>;
}

/** The connection's tools, read when opened (rakazo connection-tools card). */
function ToolList({ connectionId }: { connectionId: string }) {
  const [shown, setShown] = useState(false);
  const tools = useQuery({ queryKey: ["connection-tools", connectionId], queryFn: () => connectionTools(connectionId), enabled: shown });
  return <div className="grid gap-2 rounded-xl border border-border p-3">
    <button type="button" aria-expanded={shown} className="flex items-center justify-between text-sm font-medium" onClick={() => setShown((value) => !value)}>{tools.data ? `${tools.data.tools.length} ${tools.data.tools.length === 1 ? "tool" : "tools"}` : "Tools"}{shown ? <IconChevronUp className="size-4" /> : <IconChevronDown className="size-4" />}</button>
    {shown && (tools.isError ? <p role="alert" className="text-xs">{connectorErrorMessage(tools.error)}</p> : !tools.data ? <p role="status" className="text-xs">Loading tools…</p> : tools.data.tools.length === 0 ? <p className="text-xs text-muted-foreground">No tools available.</p> : <ul className="grid max-h-60 gap-1 overflow-auto text-xs">{tools.data.tools.map((tool) => <li key={tool.slug}>{tool.slug}{tool.readOnly ? " · read-only" : ""}</li>)}</ul>)}
  </div>;
}

/** Apps from every managed connector the server has on (rakazo integrations); nothing when none is. */
export default function AppsSection({ botId, local, scope = "all" }: { botId?: string; local: boolean; scope?: Scope }) {
  const config = useQuery({ queryKey: ["connections-config"], queryFn: connectionsConfig });
  if (config.isError) return <p role="alert">Could not load connector configuration.</p>;
  if (!config.data) return <p role="status">Loading connector configuration…</p>;
  return config.data.enabled ? <EnabledApps botId={botId} local={local} scope={scope} /> : null;
}
