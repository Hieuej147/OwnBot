// Adapted from OpenBot browser-activity.tsx (MIT, Copyright (c) 2026 CopilotKit).
import { browserSummary, type browserStepDetails } from "@ownbot/client-core";
import type { ReactNode } from "react";
import { ToolLine } from "./tool-line";

type Step = { id: string; details: NonNullable<ReturnType<typeof browserStepDetails>>; line: ReactNode; runningToolId?: string | undefined };

export function BrowserActivity({ steps, active }: { steps: Step[]; active: boolean }) {
  const { label, detail, running } = browserSummary(steps.map((step) => step.details), active);
  return <ToolLine label={label} detail={detail ? `· ${detail}` : undefined} icon="world" running={running} data-browser-activity=""
    runningToolIds={steps.flatMap(({ runningToolId, details }) => runningToolId && details.pending ? [runningToolId] : [])}>
    <ol className="space-y-2">
      {steps.map(({ id, details: step, line }) => <li key={id} className="min-w-0">
        {line}
        {step.href && <a href={step.href} target="_blank" rel="noopener noreferrer"
          className="block truncate underline decoration-muted-foreground/40 underline-offset-2 hover:decoration-current">
          {step.title ?? step.href}
        </a>}
      </li>)}
    </ol>
  </ToolLine>;
}
