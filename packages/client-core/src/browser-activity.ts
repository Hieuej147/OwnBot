// Adapted from OpenBot browser-activity.tsx (MIT, Copyright (c) 2026 CopilotKit).
import { asText } from "./tool-result.ts";
import { toolLineOutcome, traceCallInput } from "./tool-line.ts";
import type { ToolCardInput } from "./tool-state.ts";

const navigationTools = new Set(["computer_navigate", "browser_navigate", "browser_open", "open_page"]);
const browserTools = new Set([...navigationTools, "computer_read", "computer_snapshot", "computer_click", "computer_type",
  "computer_key", "computer_scroll", "browser_read", "browser_snapshot", "browser_act", "browser_click", "browser_type",
  "browser_key", "browser_scroll", "browser"]);

function objectOf(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

type BrowserCall = Pick<ToolCardInput, "result" | "isError" | "isPreliminary" | "artifact" | "approval"> & {
  toolName: string;
  argsText: string;
  interrupt?: unknown;
};

export function browserStepDetails(step: BrowserCall, liveError?: string) {
  if (step.interrupt || (step.approval && step.approval.approved === undefined && !step.approval.resolution)) return;
  const call = traceCallInput(step);
  const name = call.name.toLowerCase();
  if (!browserTools.has(name)) return;
  const text = typeof step.result === "string" ? asText(step.result) : step.result;
  const result = objectOf(text);
  const navigation = navigationTools.has(name);
  const rawUrl = result.url ?? (navigation ? call.args.url : undefined);
  let url: URL | undefined;
  try {
    if (typeof rawUrl === "string") {
      const parsed = new URL(rawUrl);
      if ((parsed.protocol === "https:" || parsed.protocol === "http:") && !parsed.username && !parsed.password) url = parsed;
    }
  } catch {
    // A partial streaming URL is not a link yet.
  }
  const outcome = toolLineOutcome({ ...step, status: { type: "running" }, now: 0, liveError });
  const failed = outcome.failed || outcome.refused;
  return {
    href: url?.href,
    title: typeof result.title === "string" && result.title.trim() ? result.title : url?.hostname,
    failed,
    visited: navigation && result.ok === true && !failed,
    pending: (step.result === undefined || step.isPreliminary === true) && !failed,
  };
}

type Details = NonNullable<ReturnType<typeof browserStepDetails>>;
type GroupedStep<T> = { kind: "step"; item: T } | { kind: "browser"; steps: { item: T; details: Details }[] };

/** Fold consecutive browser calls, leaving intervening trace rows in place. */
export function groupBrowserSteps<T>(items: readonly T[], detailsOf: (item: T) => Details | undefined): GroupedStep<T>[] {
  const grouped: GroupedStep<T>[] = [];
  for (const item of items) {
    const details = detailsOf(item);
    if (!details) {
      grouped.push({ kind: "step", item });
      continue;
    }
    const last = grouped.at(-1);
    if (last?.kind === "browser") last.steps.push({ item, details });
    else grouped.push({ kind: "browser", steps: [{ item, details }] });
  }
  return grouped;
}

export function browserSummary(steps: readonly Details[], active: boolean) {
  const pages = steps.filter((step) => step.visited).length;
  const issues = steps.filter((step) => step.failed).length;
  const running = active && steps.some((step) => step.pending);
  const label = running ? "Browsing…" : pages
    ? `Browsed ${pages} ${pages === 1 ? "page" : "pages"}` : "Browser activity";
  const detail = issues ? `${issues} ${issues === 1 ? "issue" : "issues"}` : undefined;
  return { label, detail, running };
}
