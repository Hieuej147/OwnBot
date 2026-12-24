import { IconTextWrap } from "@tabler/icons-react";
import { useMemo, useState } from "react";
import { useHighlightedCode } from "../../hooks/use-highlighted-code";
import { prettyJson } from "../../lib/files/code-preview";
import { StaticHtmlPreviewFrame } from "../chat/html-frame";
import { Button } from "../ui/button";
import { CodeBlock, CodeBlockActions, CodeBlockContent, CodeBlockCopyButton, CodeBlockHeader, CodeBlockLine } from "../ui/code-block";

export function CodePreview({ name, text, language, partial }: { name: string; text: string; language: string; partial: boolean }) {
  const [pretty, setPretty] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [htmlPreview, setHtmlPreview] = useState(false);
  const formatted = useMemo(() => language === "json" && !partial ? prettyJson(text) : undefined, [text, partial, language]);
  const source = pretty ? formatted ?? text : text;
  const isHtml = language === "html";
  return <CodeBlock className="bg-card">
    <CodeBlockHeader className="flex-wrap pb-2">
      {isHtml && <div role="group" aria-label="HTML view" className="flex gap-1">
        <Button variant={htmlPreview ? "ghost" : "secondary"} size="xs" aria-pressed={!htmlPreview}
          onClick={() => setHtmlPreview(false)}>Source</Button>
        <Button variant={htmlPreview ? "secondary" : "ghost"} size="xs" aria-pressed={htmlPreview}
          onClick={() => setHtmlPreview(true)}>Preview</Button>
      </div>}
      {!htmlPreview && <CodeBlockActions>
        {language === "json" && <Button variant="ghost" size="xs" disabled={formatted === undefined} aria-pressed={pretty}
          className="aria-pressed:bg-muted" onClick={() => setPretty(!pretty)}>Pretty print</Button>}
        <Button variant="ghost" size="icon-xs" aria-label="Wrap lines" aria-pressed={wrap}
          className="aria-pressed:bg-muted" onClick={() => setWrap(!wrap)}><IconTextWrap /></Button>
        <CodeBlockCopyButton value={source} />
      </CodeBlockActions>}
    </CodeBlockHeader>
    {htmlPreview ? <StaticHtmlPreviewFrame summary={`Preview of ${name}`} html={text} /> : <CodeSource text={source} language={language} wrap={wrap} />}
  </CodeBlock>;
}

function CodeSource({ text, language, wrap }: { text: string; language: string; wrap: boolean }) {
  // A large source can have hundreds of thousands of lines. Keep it in one text node.
  if (text.length > 50_000 || text.split("\n", 2501).length > 2500) {
    return <CodeBlockContent wrap={wrap} aria-label={`${language} source`}>{text}</CodeBlockContent>;
  }
  return <HighlightedSource text={text} language={language} wrap={wrap} />;
}

function HighlightedSource({ text, language, wrap }: { text: string; language: string; wrap: boolean }) {
  const lines = useHighlightedCode(text, language);
  return <CodeBlockContent wrap={wrap} lineNumbers={lines.length > 1} aria-label={`${language} source`}>
    {lines.map((line, index) => <CodeBlockLine key={index}>{line}</CodeBlockLine>)}
  </CodeBlockContent>;
}
