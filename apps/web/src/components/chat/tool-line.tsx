// Adapted from OpenBot ToolLine (MIT, Copyright (c) 2026 CopilotKit).
import { useEffect, useRef, type ReactNode } from "react";
import {
  IconBrain, IconCalendar, IconChecklist, IconDeviceDesktop, IconFile, IconFilePencil, IconLink,
  IconMessageQuestion, IconPhoto, IconPlug, IconRobot, IconSearch, IconTerminal, IconWorld,
} from "@tabler/icons-react";
import { toolLineLabel, type ToolIcon } from "@ownbot/client-core";
import { cn } from "../../lib/utils";
import { AppIcon } from "../ui/app-icon";

const icons = {
  terminal: IconTerminal, file: IconFile, "file-pencil": IconFilePencil, world: IconWorld, search: IconSearch,
  link: IconLink, photo: IconPhoto, brain: IconBrain, checklist: IconChecklist, calendar: IconCalendar,
  "device-desktop": IconDeviceDesktop, robot: IconRobot, "message-question": IconMessageQuestion, plug: IconPlug,
} satisfies Record<ToolIcon, typeof IconTerminal>;

export function ToolLine({ label, detail, icon, logo, running, refused, failed, reveal, children, runningToolIds, ...attributes }: {
  label: string;
  detail?: string | undefined;
  icon: ToolIcon;
  logo?: string | null | undefined;
  running?: boolean | undefined;
  refused?: boolean | undefined;
  failed?: boolean | undefined;
  reveal?: boolean | undefined;
  children?: ReactNode;
  runningToolIds?: readonly string[] | undefined;
  "data-tool"?: string;
  "data-state"?: string;
  "data-subagent"?: string;
  "data-browser-activity"?: string;
  "data-reasoning"?: string;
}) {
  const disclosure = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (reveal && disclosure.current) disclosure.current.open = true;
  }, [reveal]);
  const tone = refused ? "text-destructive" : failed ? "text-amber-600 dark:text-amber-500" : "text-muted-foreground";
  const Icon = icons[icon];
  const fallback = <Icon aria-hidden="true" data-tool-icon={icon} className="size-4 shrink-0" />;
  const line = <span className={cn("inline-flex min-w-0 max-w-full items-center gap-1.5 text-sm", tone)}>
    {logo ? <AppIcon logo={logo} className="size-4 shrink-0 object-contain" fallback={fallback} /> : fallback}
    <span data-running-tool-ids={running ? runningToolIds?.join(" ") : undefined}
      className={cn("min-w-0 shrink-0 truncate", running && "tool-line-running")}>{toolLineLabel(label, { refused, failed })}</span>
    {detail && <span className="truncate opacity-70" title={detail}>{detail}</span>}
  </span>;
  if (!children) return <div className="my-1.5 min-w-0 max-w-full" {...attributes}>{line}</div>;
  return <details ref={disclosure} className="tool-line my-1.5 min-w-0 max-w-full" {...attributes}>
    <summary className="flex cursor-pointer list-none items-center gap-1.5">
      <span aria-hidden="true" className="tool-line-chevron shrink-0 text-xs text-muted-foreground transition-transform motion-reduce:transition-none">▸</span>
      {line}
    </summary>
    <div className="mt-2 max-h-80 overflow-auto border-l pl-3 text-xs [&_h1]:text-sm [&_h2]:text-xs [&_h3]:text-xs [&_h4]:text-xs [&_h1]:font-medium [&_h2]:font-medium [&_h3]:font-medium">
      {children}
    </div>
  </details>;
}
