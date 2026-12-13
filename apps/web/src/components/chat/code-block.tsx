import { useState } from "react";
import { IconDownload, IconFileCode, IconTextWrap } from "@tabler/icons-react";
import { useHighlightedCode } from "../../hooks/use-highlighted-code";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import {
  CodeBlock, CodeBlockActions, CodeBlockContent, CodeBlockCopyButton, CodeBlockHeader, CodeBlockLine, CodeBlockTitle,
} from "../ui/code-block";

/** File endings for languages whose name is not already one. */
const EXTENSIONS: Record<string, string> = {
  bash: "sh", shell: "sh", zsh: "sh", javascript: "js", typescript: "ts", python: "py", markdown: "md",
  yaml: "yml", ruby: "rb", rust: "rs", kotlin: "kt", csharp: "cs", text: "txt", plaintext: "txt",
};

function fileName(language: string) {
  const name = language.toLowerCase();
  // The bot chooses the language; only a plain short name may become a file ending.
  return `code.${Object.hasOwn(EXTENSIONS, name) ? EXTENSIONS[name] : (/^[a-z0-9]{1,8}$/.test(name) ? name : "txt")}`;
}

function download(text: string, name: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

/** A block of code in a message: its language, and buttons to wrap, download and copy it. */
export function ChatCodeBlock({ text, language = "", className }: { text: string; language?: string | undefined; className?: string }) {
  const [wrap, setWrap] = useState(false);
  const lines = useHighlightedCode(text, language);
  return (
    <CodeBlock className={cn("bg-card", className)}>
      <CodeBlockHeader>
        <CodeBlockTitle><IconFileCode aria-hidden="true" />{language || "Code"}</CodeBlockTitle>
        <CodeBlockActions>
          <Button variant="ghost" size="icon-xs" aria-label="Wrap lines" aria-pressed={wrap}
            className="aria-pressed:bg-muted aria-pressed:text-foreground" onClick={() => setWrap(!wrap)}><IconTextWrap /></Button>
          <Button variant="ghost" size="icon-xs" aria-label="Download code"
            onClick={() => download(text, fileName(language))}><IconDownload /></Button>
          <CodeBlockCopyButton value={text} />
        </CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent wrap={wrap} lineNumbers={lines.length > 1} aria-label={language ? `${language} code` : "Code"}>
        {lines.map((line, index) => <CodeBlockLine key={index}>{line}</CodeBlockLine>)}
      </CodeBlockContent>
    </CodeBlock>
  );
}
