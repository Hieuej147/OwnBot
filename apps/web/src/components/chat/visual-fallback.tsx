export function SurfaceSummary({ summary }: { summary: string }) {
  return <p className="whitespace-pre-wrap break-words text-sm">{summary}</p>;
}

export function VisualFallback({ title, summary }: { title?: string | undefined; summary?: string | undefined }) {
  return <div className="min-w-0 space-y-1 rounded-md border border-border p-3 wrap-anywhere">
    <p className="text-sm font-medium">{title ?? "Visual"}</p>
    {summary && <SurfaceSummary summary={summary} />}
    <p className="text-xs text-muted-foreground" role="status">Could not show this visual</p>
  </div>;
}

