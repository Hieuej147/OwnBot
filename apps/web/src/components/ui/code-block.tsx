// Adapted from shadcn/ui registry/base-nova/ui/code-block.tsx (MIT, © shadcn).
import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import { IconCheck, IconCopy, IconX } from "@tabler/icons-react";
import { cn } from "../../lib/utils";
import { Button } from "./button";

export function CodeBlock({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="code-block"
      className={cn(
        "group/code-block relative flex w-full min-w-0 flex-col overflow-hidden rounded-lg border border-input text-sm text-foreground has-[>[data-slot=code-block-content]:focus-visible]:border-ring has-[>[data-slot=code-block-content]:focus-visible]:ring-3 has-[>[data-slot=code-block-content]:focus-visible]:ring-ring/50 dark:bg-input/30",
        className,
      )}
      {...props}
    />
  );
}

export function CodeBlockHeader({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="code-block-header"
    className={cn("flex min-w-0 shrink-0 items-center gap-2 px-3 pt-3 text-muted-foreground", className)} {...props} />;
}

export function CodeBlockTitle({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="code-block-title"
      className={cn(
        "min-w-0 truncate font-sans text-sm font-medium text-foreground *:[svg]:me-1.5 [&_svg]:pointer-events-none [&_svg]:inline-block [&_svg]:size-3.5 [&_svg]:align-middle",
        className,
      )}
      {...props}
    />
  );
}

export function CodeBlockActions({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="code-block-actions" className={cn("-my-1 ms-auto -me-1.5 flex shrink-0 items-center gap-1", className)} {...props} />;
}

export function CodeBlockCopyButton({ value, label = "Code" }: { value: string; label?: string }) {
  const [result, setResult] = useState<"copied" | "failed">();

  useEffect(() => {
    if (!result) return;
    const timeout = setTimeout(() => setResult(undefined), 2000);
    return () => clearTimeout(timeout);
  }, [result]);

  async function copy() {
    try {
      // A page opened over plain HTTP has no clipboard; that fails here too.
      await navigator.clipboard.writeText(value);
      setResult("copied");
    } catch {
      setResult("failed");
    }
  }

  return (
    <>
      {result === "failed" && <span aria-hidden="true" className="text-xs text-destructive">Could not copy {label.toLowerCase()}.</span>}
      <Button data-slot="code-block-copy-button" variant="ghost" size="icon-xs" aria-label={`Copy ${label.toLowerCase()}`} onClick={() => void copy()}>
        {result === "copied" ? <IconCheck /> : result === "failed" ? <IconX /> : <IconCopy />}
      </Button>
      <span role={result ? "status" : undefined} aria-live="polite" className="sr-only">
        {result === "copied" ? `${label} copied.` : result === "failed" ? `Could not copy ${label.toLowerCase()}.` : ""}
      </span>
    </>
  );
}

/** The code: one `CodeBlockLine` per line. */
export function CodeBlockContent({ className, children, wrap = false, lineNumbers = false, ...props }:
  ComponentProps<"pre"> & { wrap?: boolean; lineNumbers?: boolean }) {
  return (
    <pre
      data-slot="code-block-content"
      data-wrap={wrap || undefined}
      data-numbered={lineNumbers || undefined}
      dir="ltr"
      tabIndex={0}
      className={cn(
        "min-h-0 min-w-0 overflow-auto px-3 py-3 text-start font-mono leading-relaxed outline-none [counter-reset:line] [scrollbar-width:thin] group-has-data-[slot=code-block-header]/code-block:pt-2 data-wrap:wrap-break-word data-wrap:whitespace-pre-wrap",
        className,
      )}
      {...props}
    >
      <code data-slot="code-block-code"
        className="grid min-h-lh min-w-max content-start in-data-numbered:grid-cols-[auto_1fr] in-data-wrap:min-w-0">
        {children}
      </code>
    </pre>
  );
}

export function CodeBlockLine({ children }: { children: ReactNode }) {
  const empty = !children || (Array.isArray(children) && children.length === 0);
  return (
    <span
      data-slot="code-block-line"
      className="relative -mx-3 block min-h-lh px-3 before:min-w-6 before:text-end before:text-muted-foreground in-data-numbered:col-span-2 in-data-numbered:grid in-data-numbered:grid-cols-subgrid in-data-numbered:gap-x-3 in-data-numbered:[counter-increment:line] in-data-numbered:before:select-none in-data-numbered:before:content-[counter(line)] in-data-numbered:supports-[content:counter(line)_/_'']:before:content-[counter(line)_/_'']"
    >
      {/* An empty line holds a newline so copying a selection keeps blank lines. */}
      <span data-slot="code-block-line-content" className="min-w-0">{empty ? "\n" : children}</span>
    </span>
  );
}
