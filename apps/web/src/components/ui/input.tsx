// Classes ported from OpenBot app/src/components/ui/input.tsx (MIT, © CopilotKit).
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils";

export const fieldClassName =
  "w-full min-w-0 rounded-lg border border-input bg-transparent px-2.5 text-base transition-colors outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:bg-input/50 disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 md:text-sm dark:bg-input/30 dark:disabled:bg-input/80";

export const fieldHeightClassName = "h-9 py-1";

export function Input({ className, ...props }: ComponentProps<"input">) {
  return <input data-slot="input" className={cn(fieldClassName, fieldHeightClassName, className)} {...props} />;
}
