// Adapted from OpenBot browser-activity.tsx (MIT, Copyright (c) 2026 CopilotKit).
import { browserSummary, type browserStepDetails } from "@ownbot/client-core";
import type { ReactNode } from "react";

type Step = { id: string; details: NonNullable<ReturnType<typeof browserStepDetails>>; card: ReactNode };

export function BrowserActivity({ steps, active }: { steps: Step[]; active: boolean }) {
  const { label, detail, running } = browserSummary(steps.map((step) => step.details), active);
  return <details className="tool-line min-w-0" data-browser-activity="">
    <summary className="flex cursor-pointer list-none items-baseline gap-1.5">
      <span aria-hidden className="tool-line-chevron shrink-0 text-xs text-muted-foreground transition-transform motion-reduce:transition-none">▸</span>
      <span className={running ? "tool-line-running" : undefined}>{label}</span>
      {detail && <span className="text-xs"> · {detail}</span>}
    </summary>
    <ol className="mt-2 space-y-2 border-l border-border py-1 pl-3 text-xs">
      {steps.map(({ id, details: step, card }) => <li key={id} className="min-w-0">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="shrink-0">{step.label}</span>
          {step.href && <a href={step.href} target="_blank" rel="noopener noreferrer"
            className="truncate underline decoration-muted-foreground/40 underline-offset-2 hover:decoration-current">
            {step.title ?? step.href}
          </a>}
          {step.pending && <span>{active ? "In progress" : "Not completed"}</span>}
        </div>
        {step.failed && <p className="mt-0.5 text-destructive">{step.reason ?? "This step could not be completed."}</p>}
        {card}
      </li>)}
    </ol>
  </details>;
}
