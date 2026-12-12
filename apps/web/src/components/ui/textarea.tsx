// Classes ported from OpenBot app/src/components/ui/textarea.tsx (MIT, © CopilotKit).
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils";
import { fieldClassName } from "./input";

export function Textarea({ className, ...props }: ComponentProps<"textarea">) {
  return <textarea data-slot="textarea" className={cn(fieldClassName, "min-h-16 py-2", className)} {...props} />;
}
