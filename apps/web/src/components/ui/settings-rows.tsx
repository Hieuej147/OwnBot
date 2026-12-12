import type { ReactNode } from "react";

/** A titled list of settings rows sharing one bordered surface (rakazo SettingsGroup). */
export function SettingsGroup({ title, action, label, children }: { title?: ReactNode; action?: ReactNode; label?: string; children: ReactNode }) {
  return (
    <section aria-label={label}>
      {title ? (
        <div className="mb-2 flex items-center justify-between gap-3 px-1">
          <h3 className="text-sm font-medium text-foreground">{title}</h3>
          {action}
        </div>
      ) : null}
      <div className="divide-y divide-border rounded-xl border border-border">{children}</div>
    </section>
  );
}

/** One setting: label then control, side by side when they fit, optional detail below (rakazo SettingsRow). */
export function SettingsRow({ label, control, children }: { label: ReactNode; control?: ReactNode; children?: ReactNode }) {
  return (
    <div className="px-4 py-3">
      <div className="flex min-h-9 flex-wrap items-center justify-between gap-x-4 gap-y-2">
        {/* basis-64: a long description wraps beside the control instead of pushing it below. */}
        <div className="min-w-0 flex-1 basis-64 text-sm text-foreground">{label}</div>
        {control ? <div className="flex max-w-full min-w-0 items-center gap-2">{control}</div> : null}
      </div>
      {children}
    </div>
  );
}

/** A small label next to a name (Admin, Removed…). */
export function Badge({ children }: { children: ReactNode }) {
  return <span className="shrink-0 rounded-full border border-border bg-accent px-2 py-0.5 text-xs font-medium text-foreground">{children}</span>;
}

/** The round initial a person or account shows before their name. */
export function Initial({ text }: { text: string }) {
  return (
    <span aria-hidden="true" className="grid size-9 shrink-0 place-items-center rounded-full border border-border bg-accent text-sm font-medium text-foreground">
      {(text.trim()[0] ?? "?").toUpperCase()}
    </span>
  );
}
