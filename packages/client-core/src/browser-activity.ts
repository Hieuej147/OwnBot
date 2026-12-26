// Adapted from OpenBot browser-activity.tsx (MIT, Copyright (c) 2026 CopilotKit).
import { PROVIDER_ACTIVITY_TOOL, storedCallTarget } from "@ownbot/contracts";
import { asText } from "./tool-result.ts";

const labels: Record<string, string> = {
  computer_navigate: "Opened page",
  computer_read: "Read page",
  computer_snapshot: "Inspected page",
  computer_click: "Clicked on page",
  computer_type: "Filled in field",
  computer_key: "Pressed key",
  computer_scroll: "Scrolled page",
  browser_navigate: "Opened page",
  browser_snapshot: "Inspected page",
  browser_act: "Acted on page",
  computer_act: "Interacted with desktop",
  computer_observe: "Inspected desktop",
  computer_save_screenshot: "Saved screenshot",
};

function objectOf(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

type BrowserCall = {
  toolName: string;
  argsText: string;
  result?: unknown;
  isError?: boolean | undefined;
  isPreliminary?: boolean | undefined;
  artifact?: unknown;
  approval?: { approved?: boolean | undefined; resolution?: string | undefined } | undefined;
  interrupt?: unknown;
};

export function browserStepDetails(step: BrowserCall, liveError?: string) {
  if (step.interrupt || (step.approval && step.approval.approved === undefined && !step.approval.resolution)) return;
  const target = storedCallTarget({ name: step.toolName, arguments: step.argsText });
  let { name } = target;
  let args = objectOf(target.arguments);
  if (name === PROVIDER_ACTIVITY_TOOL && typeof args.tool === "string") {
    name = args.tool;
    args = objectOf(args.input);
  }
  if (!Object.hasOwn(labels, name)) return;
  const text = typeof step.result === "string" ? asText(step.result) : step.result;
  const result = objectOf(text);
  const navigation = name === "computer_navigate" || name === "browser_navigate";
  const rawUrl = result.url ?? (navigation ? args.url : undefined);
  let url: URL | undefined;
  try {
    if (typeof rawUrl === "string") {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") url = parsed;
    }
  } catch {
    // A partial streaming URL is not a link yet.
  }
  const error = objectOf(step.artifact).error ?? liveError ?? result.error;
  const failed = result.ok === false || result.refused === true || step.isError === true ||
    step.approval?.approved === false || !!step.approval?.resolution ||
    (typeof error === "string" && error !== "truncated") || (typeof text === "string" && text.startsWith("Error:"));
  return {
    label: labels[name]!,
    href: url?.href,
    title: typeof result.title === "string" && result.title.trim() ? result.title : url?.hostname,
    failed,
    reason: typeof result.reason === "string" ? result.reason : typeof result.message === "string" ? result.message : undefined,
    visited: navigation && result.ok === true && !failed,
    pending: (step.result === undefined || step.isPreliminary === true) && !failed,
  };
}

type Details = NonNullable<ReturnType<typeof browserStepDetails>>;
type GroupedStep<T> = { kind: "step"; item: T } | { kind: "browser"; steps: { item: T; details: Details }[] };

/** Fold consecutive browser calls, leaving intervening trace rows in place. */
export function groupBrowserSteps<T>(items: readonly T[], detailsOf: (item: T) => Details | undefined,
  breaksBefore: (item: T) => boolean = () => false): GroupedStep<T>[] {
  const grouped: GroupedStep<T>[] = [];
  for (const item of items) {
    const details = detailsOf(item);
    if (!details) {
      grouped.push({ kind: "step", item });
      continue;
    }
    const last = grouped.at(-1);
    if (last?.kind === "browser" && !breaksBefore(item)) last.steps.push({ item, details });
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
