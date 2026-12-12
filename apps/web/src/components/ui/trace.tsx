// Adapted from shadcn/ui's Radix Trace: https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/trace.tsx
import type { ComponentProps } from "react";
import { IconChevronRight } from "@tabler/icons-react";
import { cn } from "../../lib/utils";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./collapsible";

export function Trace({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="trace" className={cn("flex w-full min-w-0 flex-col", className)} {...props} />;
}

export function TraceLine({ className, status, ...props }: ComponentProps<"span"> & { status?: "running" | "error" | "pending" }) {
  return <span data-slot="trace-line" data-status={status} className={cn("flex min-w-0 items-center gap-2 text-muted-foreground data-[status=error]:text-foreground data-[status=pending]:opacity-60", className)} {...props} />;
}

export function TraceIcon({ className, ...props }: ComponentProps<"span">) {
  return <span data-slot="trace-icon" aria-hidden="true" className={cn("flex shrink-0 items-center justify-center [&_svg]:size-4", className)} {...props} />;
}

export function TraceTitle({ className, ...props }: ComponentProps<"span">) {
  return <span data-slot="trace-title" className={cn("min-w-0 truncate font-medium", className)} {...props} />;
}

export function TraceDescription({ className, ...props }: ComponentProps<"span">) {
  return <span data-slot="trace-description" className={cn("text-muted-foreground", className)} {...props} />;
}

export function TraceCollapsible({ className, ...props }: ComponentProps<typeof Collapsible>) {
  return <Collapsible data-slot="trace-collapsible" className={cn("flex min-w-0 flex-col", className)} {...props} />;
}

export function TraceCollapsibleTrigger({ className, children, ...props }: ComponentProps<typeof CollapsibleTrigger>) {
  return <CollapsibleTrigger data-slot="trace-collapsible-trigger" className={cn("group/trace flex max-w-full min-w-0 cursor-pointer items-center gap-1 text-left focus-visible:outline-2 focus-visible:outline-offset-2", className)} {...props}>
    {children}<TraceIcon className="transition-transform group-aria-expanded/trace:rotate-90"><IconChevronRight /></TraceIcon>
  </CollapsibleTrigger>;
}

export function TraceCollapsibleContent({ className, ...props }: ComponentProps<typeof CollapsibleContent>) {
  return <CollapsibleContent data-slot="trace-collapsible-content" className={cn("min-w-0", className)} {...props} />;
}
