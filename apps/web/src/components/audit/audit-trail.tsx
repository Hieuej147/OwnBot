import { useState } from "react";
import { AUDIT_OUTCOMES, AUDIT_VIEWS, INITIATOR_KINDS, type AuditRow } from "@ownbot/contracts";
import { type AuditScope, downloadAudit } from "../../lib/governance/actions";
import { type AuditFilters, auditUrl, readAuditFilters } from "../../app/routes";
import { useShellNavigation } from "../../app/use-shell-navigation";
import { useBotList } from "../../lib/bots/queries";
import { AUDIT_VIEW_LABELS, DECISION_LABELS, INITIATOR_LABELS, dayBound, dayOf, decidedBy } from "../../lib/governance/describe";
import { useAuditTrail } from "../../lib/governance/queries";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

const SELECT = "h-9 rounded-lg border border-input bg-transparent px-2.5 text-sm dark:bg-input/30";

function Filters({ scope, value, onApply }: { scope: AuditScope; value: AuditFilters; onApply: (value: AuditFilters) => void }) {
  const [draft, setDraft] = useState(value);
  const text = (key: "tool" | "botId" | "userId", label: string) => (
    <label className="grid min-w-0 gap-1 text-sm">{label}<Input value={draft[key] ?? ""} onChange={(event) => setDraft({ ...draft, [key]: event.target.value || undefined })} /></label>
  );
  return (
    <form className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" onSubmit={(event) => { event.preventDefault(); onApply(draft); }}>
      <label className="grid gap-1 text-sm">From<Input type="date" value={dayOf(draft.from)} onChange={(event) => setDraft({ ...draft, from: dayBound(event.target.value, "start") })} /></label>
      <label className="grid gap-1 text-sm">To<Input type="date" value={dayOf(draft.to)} onChange={(event) => setDraft({ ...draft, to: dayBound(event.target.value, "end") })} /></label>
      <label className="grid gap-1 text-sm">Started by<select className={SELECT} value={draft.initiator ?? ""} onChange={(event) => setDraft({ ...draft, initiator: INITIATOR_KINDS.find((kind) => kind === event.target.value) })}><option value="">Anyone</option>{INITIATOR_KINDS.map((kind) => <option key={kind} value={kind}>{INITIATOR_LABELS[kind]}</option>)}</select></label>
      <label className="grid gap-1 text-sm">Outcome<select className={SELECT} value={draft.outcome ?? ""} onChange={(event) => setDraft({ ...draft, outcome: AUDIT_OUTCOMES.find((outcome) => outcome === event.target.value) })}><option value="">All outcomes</option>{AUDIT_OUTCOMES.map((outcome) => <option key={outcome} value={outcome}>{DECISION_LABELS[outcome]}</option>)}</select></label>
      {text("tool", "Tool")}
      {text("botId", "Bot ID")}
      {scope === "everyone" && text("userId", "Person ID")}
      <div className="flex items-end gap-2"><Button type="submit">Apply filters</Button><Button type="button" variant="outline" onClick={() => onApply({ view: value.view })}>Clear</Button></div>
    </form>
  );
}

function Row({ row, scope, botName }: { row: AuditRow; scope: AuditScope; botName: (id: string | null) => string }) {
  return (
    <tr className="border-b border-border align-top">
      <td className="p-2 whitespace-nowrap"><time dateTime={row.createdAt}>{new Date(row.createdAt).toLocaleString()}</time></td>
      <td className="max-w-48 break-words p-2"><span className="font-medium">{row.action}</span><br /><span className="text-xs text-muted-foreground">{row.eventType}</span></td>
      <td className="max-w-40 break-words p-2">{botName(row.botId)}{scope === "everyone" && <><br /><span className="break-all text-xs text-muted-foreground">{row.userId}</span></>}</td>
      <td className="p-2">{row.initiatorKind === "system" ? "OwnBot" : INITIATOR_LABELS[row.initiatorKind]}</td>
      <td className="max-w-72 break-words p-2">
        <span className="font-medium">{DECISION_LABELS[row.outcome]}</span>
        <br /><span className="text-xs text-muted-foreground">{decidedBy(row)}</span>
        {row.trialRuleLabel && <><br /><span className="text-xs">Trial: would be blocked by “{row.trialRuleLabel}”</span></>}
        {row.reason && <><br /><span className="text-xs text-muted-foreground">{row.reason}</span></>}
      </td>
    </tr>
  );
}

/**
 * The audit trail (OpenBot Audit): saved views, filters in the URL, CSV export. `mine` is the
 * person's own trail (Settings → Audit), `everyone` the deployment's (Admin → Audit).
 */
export default function AuditTrail({ scope }: { scope: AuditScope }) {
  const { location, navigate } = useShellNavigation();
  const filters = readAuditFilters(location.search);
  const view = filters.view ?? "everything";
  const query = useAuditTrail(scope, filters);
  const bots = useBotList();
  const [exporting, setExporting] = useState(false);
  const [exportNote, setExportNote] = useState<string | null>(null);
  const apply = (next: AuditFilters) => void navigate(auditUrl(next, scope));
  const botName = (id: string | null) => (id === null ? "Account" : bots.data?.find((bot) => bot.id === id)?.name ?? id);
  const rows = query.data?.pages.flatMap((page) => page.events) ?? [];

  async function exportCsv() {
    setExporting(true);
    setExportNote(null);
    try {
      const { blob, truncated } = await downloadAudit(scope, filters);
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "audit.csv";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1_000);
      setExportNote(truncated ? "The trail was longer than one export: the file holds the newest 5,000 rows. Narrow the dates for the rest." : "Exported. The export itself is recorded in the trail.");
    } catch {
      setExportNote("Could not export. Try again.");
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="grid gap-4">
      <nav aria-label="Views" className="flex flex-wrap gap-1">
        {AUDIT_VIEWS.map((id) => (
          <Button key={id} size="sm" variant={id === view ? "default" : "outline"} aria-current={id === view ? "page" : undefined} onClick={() => apply({ ...filters, view: id })}>
            {AUDIT_VIEW_LABELS[id]}
          </Button>
        ))}
      </nav>
      <Filters key={location.search} scope={scope} value={filters} onApply={(next) => apply({ ...next, view: filters.view })} />
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="outline" disabled={exporting} onClick={() => void exportCsv()}>{exporting ? "Exporting…" : "Export CSV"}</Button>
        {exportNote && <p role="status" className="text-sm text-muted-foreground">{exportNote}</p>}
      </div>
      {query.isPending && <p role="status" className="text-sm">Loading the trail…</p>}
      {query.isError && <div className="grid gap-2"><p role="alert" className="text-sm">Could not load the trail. Check the filters and try again.</p><Button variant="outline" onClick={() => void query.refetch()}>Try again</Button></div>}
      {!query.isPending && !query.isError && rows.length === 0 && <p className="text-sm text-muted-foreground">Nothing matches this view and these filters.</p>}
      {rows.length > 0 && (
        <div className="max-w-full overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead><tr className="border-b border-border">{["When", "What", scope === "everyone" ? "Bot / person" : "Bot", "Started by", "Decision"].map((title) => <th key={title} className="p-2 font-medium">{title}</th>)}</tr></thead>
            <tbody>{rows.map((row) => <Row key={row.id} row={row} scope={scope} botName={botName} />)}</tbody>
          </table>
        </div>
      )}
      {query.hasNextPage && <Button variant="outline" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>Load more</Button>}
    </div>
  );
}
