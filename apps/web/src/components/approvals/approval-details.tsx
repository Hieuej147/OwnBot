import type { ApprovalDetail } from "@ownbot/client-core";

export function ApprovalDetails({ details }: { details: readonly ApprovalDetail[] }) {
  if (!details.length) return null;
  return <dl className="mt-2 grid gap-1 text-sm">
    {details.map(({ label, value }) => <div key={label} className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="max-h-40 overflow-auto break-words whitespace-pre-wrap">{value}</dd>
    </div>)}
  </dl>;
}
