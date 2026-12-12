import { useState, type ComponentProps } from "react";
import { IconCheck, IconCopy } from "@tabler/icons-react";
import { Button } from "../ui/button";

export function CodePre(props: ComponentProps<"pre">) {
  return <pre {...props}
    className="my-2 overflow-x-auto rounded-md bg-bubble-bot-muted p-3 text-sm [&_code]:bg-transparent [&_code]:p-0 [&_code]:text-inherit" />;
}

export function CodeBlock({ text, language }: { text: string; language?: string | undefined }) {
  const [copied, setCopied] = useState<string>();
  const [error, setError] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(text);
      setError(false);
    } catch {
      setError(true);
    }
  }

  return <div className="min-w-0 rounded-md border border-border bg-bubble-bot-muted p-2">
    <div className="flex flex-wrap items-center justify-between gap-2 px-1">
      <span className="min-w-0 text-xs text-muted-foreground wrap-anywhere">{language}</span>
      <Button type="button" size="sm" variant="ghost" className="h-auto min-h-7 max-w-full whitespace-normal" onClick={() => void copy()}>
        {copied === text ? <IconCheck aria-hidden="true" /> : <IconCopy aria-hidden="true" />} Copy code
      </Button>
    </div>
    <span role="status" className={error ? "px-1 text-xs text-destructive" : "sr-only"}>
      {error ? "Could not copy code." : copied === text ? "Code copied." : ""}
    </span>
    <CodePre tabIndex={0} aria-label={language ? `${language} code` : "Code"}><code className="font-mono">{text}</code></CodePre>
  </div>;
}
