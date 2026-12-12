import type { ComponentProps } from "react";
import { cn } from "../../lib/utils";
import { fieldClassName, fieldHeightClassName } from "./input";

export function Select({ className, ...props }: ComponentProps<"select">) {
  return <select data-slot="select" className={cn(fieldClassName, fieldHeightClassName, className)} {...props} />;
}
