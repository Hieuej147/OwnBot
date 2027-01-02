import { useId, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import type { RoutineRunNowResponse, Schedule } from "@ownbot/contracts";
import type { BotRecord } from "../../../api/bots";
import { listThreads, type Thread } from "../../../api/threads";
import { configureHook, deleteRoutine, runRoutineNow, hookUrl, listFires, listRoutineRuns, listHookIntegrations, listRoutines, revokeHook, routineKey, toggleRoutine, updateRoutine } from "../../../api/routines";
import { Button } from "../../ui/button";
import { Trace, TraceLine, TraceTitle } from "../../ui/trace";
import RoutineForm from "./routine-form";
import { IconClock, IconPlayerPause, IconPlayerPlay } from "@tabler/icons-react";
import { stopRun } from "../../../lib/chat/stop-run";
import { fireStatus, routinePauseText, routineSummary, runOutcome } from "@ownbot/client-core";
import { routineError } from "../../../lib/routines/routine-error";
import { useDraftState, useLeaveGuard } from "../../account/draft-guard";
import { useBotWaits } from "../../../lib/routines/waits";
import { routineThreadsKey } from "../../../lib/threads/chat-list-sync";

interface RoutineProps {
  bot: Pick<BotRecord, "id" | "runtime">;
  compact?: boolean;
  initialRoutine?: string;
  onOpen?: (id: string) => void;
  member?: boolean;
}

export default function RoutinesSection({ bot, ...props }: RoutineProps) {
  return <section aria-label="Routines" className="grid gap-3">
    {props.compact && <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Routines</h3>}
    {/* Every bot can have routines, remote agents too (rakazo). */}
    <LocalRoutines key={bot.id} bot={bot} {...props} />
    {!props.member && <OpenWaits botId={bot.id} />}
  </section>;
}

/** Lists requests paused until a routine runs and lets the person cancel each wait. */
function OpenWaits({ botId }: { botId: string }) {
  const { list, cancel } = useBotWaits(botId);
  const waits = list.data ?? [];
  if (waits.length === 0) return null;
  return <div role="group" aria-label="Open waits" className="grid gap-2">
    <h4 className="text-xs font-semibold text-muted-foreground">Waiting for a routine run</h4>
    <ul className="grid gap-2">
      {waits.map((wait) => <li key={wait.id} className="flex items-start gap-2 rounded-xl border border-border p-3 text-sm">
        <span className="min-w-0 flex-1">
          <span className="block text-pretty">{wait.note}</span>
          <span className="block text-xs text-muted-foreground">Opened {new Date(wait.createdAt).toLocaleString()}{wait.wokenAt ? ` · Last woken ${new Date(wait.wokenAt).toLocaleString()}` : ""}</span>
        </span>
        <Button size="sm" variant="ghost" aria-label={`Cancel wait: ${wait.note}`} disabled={cancel.isPending} onClick={() => cancel.mutate(wait.id)}>Cancel</Button>
      </li>)}
    </ul>
    {cancel.error ? <p role="alert" className="text-xs text-danger">{routineError(cancel.error)}</p> : null}
  </div>;
}

function LocalRoutines({ bot, compact, initialRoutine, onOpen, member = false }: RoutineProps) {
  const client = useQueryClient();
  const leave = useLeaveGuard();
  const routines = useQuery({ queryKey: routineKey, queryFn: listRoutines });
  const threadKey = [...routineThreadsKey, bot.id];
  const threads = useQuery({ queryKey: threadKey, queryFn: () => listThreads(bot.id), enabled: !compact });
  const [selected, setSelected] = useState<string | null>(initialRoutine ?? null);
  const refresh = async () => { await Promise.all([client.invalidateQueries({ queryKey: routineKey }), client.invalidateQueries({ queryKey: threadKey }), client.invalidateQueries({ queryKey: ["routine-fires"] })]); };
  if (routines.isPending || (!compact && threads.isPending)) return <p role="status" className="text-sm text-muted-foreground">Loading routines…</p>;
  if (routines.isError || (!compact && threads.isError)) return <p role="alert" className="text-sm text-danger">Could not load routines and target threads.</p>;
  // A group's routines live in that group's settings, not among the bot's own.
  const rows = routines.data.filter((routine) => routine.botId === bot.id && !routine.channelId);
  const active = rows.find((routine) => routine.id === selected);
  const open = (id: string) => compact ? onOpen?.(id) : leave(() => setSelected(id));
  const back = () => leave(() => setSelected(null));
  if (!compact && selected === "new") return <div className="grid gap-4"><Button variant="ghost" size="sm" className="justify-self-start" onClick={back}>Back to routines</Button><RoutineForm botId={bot.id} threads={threads.data ?? []} member={member} onCancel={back} onSaved={async () => { await refresh(); setSelected(null); }} /></div>;
  if (!compact && active) return active.managed
    ? <div className="grid gap-3"><Button variant="ghost" size="sm" className="justify-self-start" onClick={back}>Back to routines</Button><ManagedRoutine routine={active} refresh={refresh} /></div>
    : <RoutineDetail routine={active} threads={threads.data ?? []} refresh={refresh} member={member} onBack={back} onDone={() => setSelected(null)} />;
  return <div className="grid gap-2">
    {rows.length === 0 && <p className="text-sm text-muted-foreground">No routines yet.</p>}
    {rows.map((routine) => routine.managed
      ? <ManagedRoutine key={routine.id} routine={routine} refresh={refresh} />
      : <RoutineRow key={routine.id} routine={routine} onOpen={() => open(routine.id)} refresh={refresh} />)}
    <Button variant="outline" size="sm" onClick={() => open("new")}>Create routine</Button>
  </div>;
}

export function ManagedRoutine({ routine, refresh }: { routine: Schedule; refresh: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return <details className="rounded-xl border border-border p-3 text-sm">
    <summary className="cursor-pointer font-medium">{routine.name} · {routine.enabled ? "Active" : "Paused"}</summary>
    <p className="mt-2 text-xs text-muted-foreground">{routineSummary(routine)}</p>
    {routine.pauseReason && <p className="text-xs text-muted-foreground">{routinePauseText[routine.pauseReason]}</p>}
    <p className="my-2 whitespace-pre-wrap">{routine.prompt}</p>
    {routine.enabled && <Button size="sm" variant="outline" disabled={busy} onClick={async () => {
      setBusy(true); setError(null);
      try { await toggleRoutine(routine.id, false); await refresh(); }
      catch (error) { setError(routineError(error)); }
      finally { setBusy(false); }
    }}>Pause routine</Button>}
    {error && <p role="alert">{error}</p>}
  </details>;
}

/** One routine, after rakazo RoutineListRow: active/paused icon, trigger summary, and Stop while it runs. */
function RoutineRow({ routine, onOpen, refresh }: { routine: Schedule; onOpen: () => void; refresh: () => Promise<void> }) {
  const history = useQuery({ queryKey: ["routine-fires", routine.id, 0], queryFn: () => listFires(routine.id) });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (history.isPending) return <p role="status" className="text-sm">Loading {routine.name} history…</p>;
  if (history.isError) return <p role="alert" className="text-sm text-danger">Could not load {routine.name} history.</p>;
  const last = history.data.fires[0];
  const live = last?.runId && last.threadId && (last.runStatus === "running" || last.runStatus === "queued") ? { runId: last.runId, threadId: last.threadId } : null;
  async function act(work: () => Promise<unknown>) { setBusy(true); setError(null); try { await work(); await refresh(); } catch (error) { setError(routineError(error)); } finally { setBusy(false); } }
  return <Trace className="gap-1 rounded-xl border border-border p-3 text-sm">
    <div className="flex items-center gap-3">
      <span aria-hidden className="grid size-5 place-items-center">{routine.enabled ? <IconClock className="size-4 text-success" /> : <IconPlayerPause className="size-3.5 text-muted-foreground" />}</span>
      <button type="button" aria-label={`Open routine ${routine.name}`} onClick={onOpen} className="min-w-0 flex-1 text-left hover:underline">
        <TraceTitle>{routine.name}</TraceTitle>
        <span className="block truncate text-xs text-muted-foreground">{routineSummary(routine)}</span>
      </button>
      {live && <Button size="sm" variant="ghost" disabled={busy} className="rounded-full bg-warning/15 text-warning" onClick={() => void act(() => stopRun(live.threadId, live.runId))}>Running · Stop</Button>}
      <input type="checkbox" aria-label={`Enable ${routine.name}`} checked={routine.enabled} disabled={busy} onChange={(event) => { const enabled = event.target.checked; void act(() => toggleRoutine(routine.id, enabled)); }} />
    </div>
    <p className="pl-8 text-xs text-muted-foreground">Next run: {routine.enabled && routine.nextRunAt ? new Date(routine.nextRunAt).toLocaleString() : routine.enabled ? "No scheduled run" : "Paused"} · Last fire: {last ? fireStatus(last) : "No fires yet"}</p>
    {routine.pauseReason && routine.pauseReason !== "disabled" && <p className="pl-8 text-xs text-muted-foreground">{routinePauseText[routine.pauseReason]}</p>}
    {error && <p role="alert">{error}</p>}
  </Trace>;
}

/** Runs the routine once now and links the thread its run is queued in. */
function RunNow({ routine }: { routine: Schedule }) {
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [queued, setQueued] = useState<RoutineRunNowResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  return <div className="flex flex-wrap items-center gap-2">
    {/* Run now works while the routine is paused (rakazo testRun). */}
    <Button size="sm" variant="outline" disabled={busy} onClick={async () => {
      setBusy(true); setError(null); setQueued(null);
      try { const run = await runRoutineNow(routine.id); setQueued(run); await Promise.all([client.invalidateQueries({ queryKey: ["routine-fires", routine.id] }), client.invalidateQueries({ queryKey: ["routine-runs", routine.id] })]); }
      catch (error) { setError(routineError(error)); } finally { setBusy(false); }
    }}><IconPlayerPlay className="size-4" />{busy ? "Starting…" : "Run now"}</Button>
    {queued && "threadId" in queued
      ? <p role="status" className="text-xs">Queued. <a className="underline" href={`?bot=${encodeURIComponent(routine.botId)}&thread=${encodeURIComponent(queued.threadId)}`}>Open run thread</a></p>
      : null}
    {error && <p role="alert" className="text-xs text-danger">{error}</p>}
  </div>;
}

function RoutineDetail({ routine, threads, refresh, member, onBack, onDone }: { routine: Schedule; threads: Thread[]; refresh: () => Promise<void>; member: boolean; onBack: () => void; onDone: () => void }) {
  const leave = useLeaveGuard();
  const [tab, setTab] = useState("configuration");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useDraftState(false, busy);
  return <div className="grid gap-4">
    <Button size="sm" variant="ghost" className="justify-self-start" onClick={onBack}>Back to routines</Button>
    <div className="flex flex-wrap items-center gap-3"><h3 className="min-w-0 flex-1 text-base font-semibold">{routine.name}</h3><RunNow routine={routine} /></div>
    {routine.pauseReason && <p className="text-sm text-muted-foreground">{routinePauseText[routine.pauseReason]}</p>}
    <nav aria-label="Routine sections" className="flex gap-1 overflow-x-auto">{(member ? ["configuration", "history"] : ["configuration", "history", "webhook"]).map((name) => <Button key={name} size="sm" variant={tab === name ? "outline" : "ghost"} aria-current={tab === name ? "page" : undefined} onClick={() => { if (tab !== name) leave(() => setTab(name)); }}>{name === "configuration" ? "Configuration" : name === "history" ? "History" : "Webhook"}</Button>)}</nav>
    {tab === "configuration" && <RoutineForm key={routine.id} botId={routine.botId} routine={routine} threads={threads} member={member} onCancel={onBack} onSaved={async () => { await refresh(); onDone(); }} />}
    {tab === "history" && <RunHistory routine={routine} />}
    {!member && tab === "webhook" && <Webhook routine={routine} refresh={refresh} />}
    {tab === "configuration" && <div className="grid gap-2 border-t border-border pt-3">
      {confirming ? <><p>Delete this routine and discard its unsaved changes?</p><div className="flex gap-2"><Button size="sm" disabled={busy} onClick={() => { setBusy(true); void deleteRoutine(routine.id).then(refresh).then(onDone).catch((error) => setError(routineError(error))).finally(() => setBusy(false)); }}>Confirm delete</Button><Button variant="ghost" size="sm" onClick={() => setConfirming(false)}>Keep routine</Button></div></> : <Button className="justify-self-start" variant="ghost" size="sm" onClick={() => setConfirming(true)}>Delete routine</Button>}
      {error && <p role="alert">{error}</p>}
    </div>}
  </div>;
}

/** Each run, newest first (rakazo run history): when it was due, how late it started, its outcome and reply. */
function RunHistory({ routine }: { routine: Schedule }) {
  const runs = useInfiniteQuery({
    queryKey: ["routine-runs", routine.id],
    queryFn: ({ pageParam }) => listRoutineRuns(routine.id, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    // A run still waiting or running is read again until it ends.
    refetchInterval: (query) => query.state.data?.pages.some((page) => page.runs.some((run) => run.status === "queued" || run.status === "running")) ? 2_000 : false,
  });
  if (runs.isPending) return <p role="status">Loading run history…</p>;
  if (runs.isError) return <p role="alert">Could not load run history.</p>;
  const rows = runs.data.pages.flatMap((page) => page.runs);
  return <div className="grid gap-2">
    {rows.length === 0 && <p>No runs yet.</p>}
    <ol aria-label="Runs" className="grid gap-2">{rows.map((run) => <li key={run.runId} className="grid gap-0.5">
      <TraceLine status={run.status === "failed" ? "error" : run.status === "queued" || run.status === "running" ? "pending" : undefined}>
        <time dateTime={run.scheduledFor}>{new Date(run.scheduledFor).toLocaleString()}</time>
        <span>{runOutcome(run)}</span>
      </TraceLine>
      {run.error && <p className="pl-6 text-xs text-danger">{run.error}</p>}
      <a className="pl-6 text-xs underline" href={`?bot=${encodeURIComponent(routine.botId)}&thread=${encodeURIComponent(run.threadId)}`}>{run.messageId ? "Open reply" : "Open run thread"}</a>
    </li>)}</ol>
    {runs.hasNextPage && <Button size="sm" variant="ghost" className="justify-self-start" disabled={runs.isFetchingNextPage} onClick={() => void runs.fetchNextPage()}>{runs.isFetchingNextPage ? "Loading…" : "Load older runs"}</Button>}
  </div>;
}

function Webhook({ routine, refresh }: { routine: Schedule; refresh: () => Promise<void> }) {
  const providerId = useId();
  const [provider, setProvider] = useState<"webhook" | "github">("webhook");
  const integrations = useQuery({ queryKey: ["bot-integrations", routine.botId], queryFn: () => listHookIntegrations(routine.botId) });
  const [secret, setSecret] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  useDraftState(false, busy);
  async function perform(work: () => Promise<void>) {
    setError(null); setBusy(true); setCopied(false);
    try { await work(); await Promise.all([refresh(), integrations.refetch()]); } catch (error) { setError(routineError(error)); } finally { setBusy(false); }
  }
  const url = hookUrl(routine.botId, provider);
  const configured = integrations.data?.some((row) => row.provider === provider && row.configured) ?? false;
  const enabled = provider === "webhook" ? routine.webhookEnabled : routine.githubEnabled;
  if (integrations.isPending) return <p role="status">Loading bot integrations…</p>;
  if (integrations.isError) return <p role="alert">Could not load bot integrations.</p>;
  return <section aria-label="Webhook settings" className="grid gap-3">
      <p className="text-sm">Bot integration · {configured ? "Configured" : "Setup required"}</p>
      <p className="text-xs text-muted-foreground">This URL and secret are shared by this bot's routines. A delivery matches up to five active routines, grouped into one run per creator in that creator's first matching target thread. Each routine has a history entry. Webhook and GitHub runs use the bot's model and thinking settings.</p>
      <fieldset disabled={busy} className="grid gap-2">
        <label htmlFor={providerId} className="text-xs">Provider</label><select id={providerId} value={provider} onChange={(event) => { setProvider(event.target.value as typeof provider); setSecret(null); setCopied(false); setError(null); }}><option value="webhook">Webhook</option><option value="github">GitHub</option></select>
        <label className="flex gap-2"><input type="checkbox" checked={enabled} onChange={(e) => void perform(async () => { await updateRoutine(routine.id, provider === "webhook" ? { webhookEnabled: e.target.checked } : { githubEnabled: e.target.checked }); })} />Enable {provider === "webhook" ? "webhook" : "GitHub"} for this routine</label>
        <p className="break-all text-xs">URL: {url}</p>
        <Button size="sm" variant="outline" onClick={() => void perform(async () => { setSecret(null); const result = await configureHook(routine.botId, provider, configured); setSecret(result.secret); })}>{configured ? "Rotate secret" : provider === "github" ? "Set up GitHub" : "Set up webhook"}</Button>
        {configured && <Button size="sm" variant="ghost" onClick={() => void perform(async () => { setSecret(null); await revokeHook(routine.botId, provider); })}>Revoke bot integration</Button>}
      </fieldset>
      {secret && <div className="grid gap-2"><p className="text-xs">Shown once. Copy this secret before dismissing.</p><output aria-label="Webhook secret" className="break-all font-mono text-xs">{secret}</output><div className="flex gap-2"><Button variant="outline" size="sm" onClick={async () => { try { await navigator.clipboard.writeText(secret); setCopied(true); } catch { setError("Could not copy. Select and copy the displayed secret."); } }}>Copy secret</Button><Button variant="ghost" size="sm" onClick={() => { setSecret(null); setCopied(false); }}>Dismiss secret</Button></div>{copied && <p role="status">Copied</p>}</div>}
      {error && <p role="alert" className="text-danger">{error}</p>}
      {provider === "github" ? <p className="text-xs">Configure a repository webhook with this URL and secret. Required headers: x-hub-signature-256 (HMAC-SHA256 of the raw body), x-github-delivery (unique delivery ID). Retries are deduplicated.</p> : <>
        <p className="text-xs text-muted-foreground">Sign the exact raw body using HMAC-SHA256. Timestamp must be within 5 minutes.</p>
        <pre className="overflow-x-auto rounded-lg bg-surface p-2 text-xs">{`set body '{"message":"hello"}'\nset ts (date +%s)\n# Set BOT_WEBHOOK_SECRET in your fish shell; never put it in shared examples.\nset sig (printf '%s.%s' "$ts" "$body" | openssl dgst -sha256 -hmac "$BOT_WEBHOOK_SECRET" -hex | awk '{print $NF}')\ncurl '${url}' -H "x-ownbot-timestamp: $ts" -H "x-ownbot-signature: sha256=$sig" -H 'content-type: application/json' --data-raw "$body"`}</pre>
      </>}
  </section>;
}
