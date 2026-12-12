import type { ComponentProps } from "react";
import { cn } from "../../lib/utils";

export function Select({ className, ...props }: ComponentProps<"select">) {
  return <select data-slot="select" className={cn("h-9 rounded-md border border-border bg-background px-3 text-sm", className)} {...props} />;
}
