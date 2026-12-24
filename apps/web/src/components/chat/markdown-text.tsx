import { useAuiState } from "@assistant-ui/react";
import { MarkdownTextPrimitive, type MarkdownTextPrimitiveProps } from "@assistant-ui/react-markdown";
import remarkGfm from "remark-gfm";
import { ChatCodeBlock } from "./code-block";
import { InteractiveTables, MarkdownTable } from "./markdown-table";

// react-markdown passes the hast `node` to every override; it must not reach the DOM element.
// Raw HTML in model output is not parsed (no rehype-raw): react-markdown renders it as text, and
// its default urlTransform keeps blanking javascript: URLs, so neither is overridden here.
const components: NonNullable<MarkdownTextPrimitiveProps["components"]> = {
  // A URL the default urlTransform blanked (javascript:) has no href; as a link it would open
  // the current page in a new tab, so it stays plain text.
  a: ({ node, href, ...props }) =>
    href ? (
      <a
        {...props}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="break-words underline underline-offset-2 hover:opacity-70"
      />
    ) : (
      <span {...props} />
    ),
  p: ({ node, ...props }) => <p {...props} className="my-2 first:mt-0 last:mb-0" />,
  ul: ({ node, ...props }) => <ul {...props} className="my-2 list-disc pl-6" />,
  ol: ({ node, ...props }) => <ol {...props} className="my-2 list-decimal pl-6" />,
  h1: ({ node, ...props }) => <h1 {...props} className="mt-4 mb-2 text-xl font-semibold" />,
  h2: ({ node, ...props }) => <h2 {...props} className="mt-4 mb-2 text-lg font-semibold" />,
  h3: ({ node, ...props }) => <h3 {...props} className="mt-3 mb-1 font-semibold" />,
  blockquote: ({ node, ...props }) => (
    <blockquote {...props} className="my-2 border-l-4 border-bubble-bot-line pl-3 opacity-80" />
  ),
  table: MarkdownTable,
  th: ({ node, className, ...props }) => (
    <th {...props} className={className ?? "border border-bubble-bot-line bg-bubble-bot-muted px-2 py-1 text-left font-semibold"} />
  ),
  td: ({ node, ...props }) => <td {...props} className="border border-bubble-bot-line px-2 py-1" />,
  // A fenced block; it draws its own <pre> and <code>, so the rule below is for inline code only.
  SyntaxHighlighter: ({ code, language }) => <ChatCodeBlock className="my-2" text={code} language={language} />,
  code: ({ node, ...props }) => (
    <code {...props} className="rounded-sm bg-bubble-bot-muted px-1 py-0.5 font-mono text-[0.9em]" />
  ),
};

// An image as a link to it: rendering one would load a URL the model chose (reasoning is untrusted
// output, and the image request itself would leak that it was shown).
const linkedImages: NonNullable<MarkdownTextPrimitiveProps["components"]> = {
  ...components,
  // A URL the default urlTransform blanked has no src: plain text, as for links.
  img: ({ src, alt }) =>
    typeof src === "string" && src !== "" ? (
      <a href={src} target="_blank" rel="noopener noreferrer" className="break-words underline underline-offset-2 hover:opacity-70">
        {alt || "image"}
      </a>
    ) : (
      <span>{alt || "image"}</span>
    ),
};

const REMARK_PLUGINS = [remarkGfm];

/**
 * The text part of an assistant message, rendered as GitHub-flavoured markdown. `images: "link"`
 * shows images as links instead of loading them.
 */
export default function MarkdownText({ smooth = true, images = "inline", interactiveTables = false, streaming = false }: {
  smooth?: boolean; images?: "inline" | "link"; interactiveTables?: boolean; streaming?: boolean;
} = {}) {
  const tablesReady = useAuiState((state) => interactiveTables && !streaming && state.part.status.type !== "running");
  return <InteractiveTables.Provider value={tablesReady}>
    <MarkdownTextPrimitive smooth={smooth && !tablesReady} remarkPlugins={REMARK_PLUGINS} components={images === "link" ? linkedImages : components} />
  </InteractiveTables.Provider>;
}
