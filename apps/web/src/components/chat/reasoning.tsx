import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useAuiState, type ReasoningMessagePartProps } from "@assistant-ui/react";
import { IconBrain, IconLoader2 } from "@tabler/icons-react";
import { Trace, TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceIcon, TraceLine, TraceTitle } from "../ui/trace";
import MarkdownText from "./markdown-text";
import { reasoningFlags } from "@ownbot/client-core";

const HEADING_LINE = /^\s{0,3}#{1,6}\s+(.+?)(?:\s+#+)?\s*$/;
// The whole line is one bold run: "**a** and **b**" is not a title.
const BOLD_LINE = /^\s*(?:\*\*([^*]+)\*\*|__([^_]+)__)\s*$/;

/**
 * First bold or heading line among the completed lines (a streaming last line may still grow),
 * ignoring fenced code. Rendered as React text.
 */
export function reasoningTitle(text: string): string | undefined {
  let fenced = false;
  for (const line of text.split("\n").slice(0, -1)) {
    if (/^\s*(?:```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const match = HEADING_LINE.exec(line) ?? BOLD_LINE.exec(line);
    const title = (match?.[1] ?? match?.[2])?.trim();
    if (title) return title.slice(0, 160);
  }
  return undefined;
}

// Turn IDs survive history imports. Bound the remembered choices for long-lived chat sessions.
const openTurns = new Map<string, boolean>();
const MAX_OPEN_TURNS = 500;

function rememberOpen(key: string, open: boolean) {
  openTurns.delete(key);
  if (open) openTurns.set(key, true);
  if (openTurns.size > MAX_OPEN_TURNS) openTurns.delete(openTurns.keys().next().value!);
}

function formatElapsed(milliseconds: number) {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

export function TurnStepsDisclosure({ id, running, waiting, activityAvatar, startedAt, endedAt, title, interrupted, stepCount, preserveOpenOnFinish, children }: {
  id: string;
  running: boolean;
  waiting: boolean;
  activityAvatar?: ReactNode;
  startedAt: number;
  endedAt: number;
  title: string | undefined;
  interrupted: boolean;
  stepCount: number | undefined;
  preserveOpenOnFinish?: boolean;
  children: ReactNode;
}) {
  const threadId = useAuiState((state) => state.threadListItem.remoteId);
  const triggerId = useId();
  const key = JSON.stringify([threadId, id]);
  const [open, setOpen] = useState(() => openTurns.has(key));
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!running) return;
    const tick = () => setNow(Date.now());
    const onVisibility = () => { if (document.visibilityState === "visible") tick(); };
    tick();
    const timer = setInterval(tick, 1000);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [running]);
  const active = running || waiting;
  const wasActive = useRef(active);
  useEffect(() => {
    if (wasActive.current && !active && !preserveOpenOnFinish) {
      rememberOpen(key, false);
      setOpen(false);
    }
    wasActive.current = active;
  }, [active, key, preserveOpenOnFinish]);

  // The panel scrolls inside a bounded height. While the turn runs it follows the newest step,
  // unless the reader has scrolled up to read an earlier one.
  const panel = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useEffect(() => {
    const element = panel.current;
    if (!running || !open || !element) return;
    const follow = () => { if (following.current) element.scrollTop = element.scrollHeight; };
    follow();
    const observer = new MutationObserver(follow);
    observer.observe(element, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [running, open]);

  const elapsed = formatElapsed((running ? now : endedAt) - startedAt);
  const label = waiting ? "Waiting for you…" : running ? (title ? `Working… ${title}` : "Working…") : interrupted ? "Stopped thinking" : `Thought for ${elapsed}`;
  return <Trace className="max-w-full text-sm" data-turn-steps="">
    <TraceCollapsible open={open} onOpenChange={(next) => {
      rememberOpen(key, next);
      setOpen(next);
    }}>
      <TraceLine status={running ? "running" : undefined}>
        {activityAvatar ?? <TraceIcon>{running ? <IconLoader2 className="animate-spin" /> : <IconBrain />}</TraceIcon>}
        <TraceCollapsibleTrigger id={triggerId}>
          <TraceTitle aria-live="polite">{label}</TraceTitle>
          {(running || stepCount !== undefined) && <span className="shrink-0 whitespace-pre text-xs">
            {running && ` · ${elapsed}`}{stepCount !== undefined && ` · ${stepCount} ${stepCount === 1 ? "step" : "steps"}`}
          </span>}
        </TraceCollapsibleTrigger>
      </TraceLine>
      <TraceCollapsibleContent keepMounted role="region" aria-labelledby={triggerId} ref={panel}
        onScroll={(event) => {
          const element = event.currentTarget;
          following.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
        }}
        className="mt-2 max-h-80 space-y-3 overflow-y-auto overscroll-contain border-l border-border pl-6 pr-2 text-muted-foreground"
        data-turn-steps-panel="">
        {children}
      </TraceCollapsibleContent>
    </TraceCollapsible>
  </Trace>;
}

export function Reasoning(part: ReasoningMessagePartProps) {
  const threadId = useAuiState((state) => state.threadListItem.remoteId);
  const { interrupted, truncated } = reasoningFlags(part, threadId);
  const live = part.status.type === "running" && part.timing?.completedAt === undefined && !interrupted;
  return <div className="min-w-0 break-words"><MarkdownText smooth={live} images="link" />{truncated && <p className="mt-1 text-xs">truncated</p>}</div>;
}
