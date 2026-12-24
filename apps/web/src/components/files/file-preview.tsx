import { TextMessagePartProvider } from "@assistant-ui/react";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { isFilePreviewOfficeType, type FilePreviewOfficeType } from "@ownbot/contracts";
import { IconDownload } from "@tabler/icons-react";
import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { fileCodeLanguage } from "../../lib/files/code-preview";
import { delimitedPreview, fetchFilePreview, fileSize } from "../../lib/files/preview";
import MarkdownText from "../chat/markdown-text";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { CodePreview } from "./code-preview";

const OfficePreview = lazy(() => import("./office-preview"));

interface PreviewFile {
  name: string;
  sizeBytes: number | undefined;
  previewPath: string | undefined;
  downloadHref: string | undefined;
}

type LoadedPreview = Awaited<ReturnType<typeof fetchFilePreview>>;
type MediaPreview = Omit<Extract<LoadedPreview, { kind: "media" }>, "bytes"> & { url: string };
type Preview = Exclude<LoadedPreview, { kind: "media" }> | MediaPreview
  | { kind: "office"; type: FilePreviewOfficeType; bytes: Uint8Array; sizeBytes: number }
  | { kind: "loading" | "error" | "pdf_unavailable"; sizeBytes?: number };

// The focus-return and download-in-header pattern follows Rakazo's ArtifactFileCard.tsx (MIT).
export function FilePreview({ file, children, className, label, portalContainer }: {
  file: PreviewFile;
  children: ReactNode;
  className: string;
  label?: string;
  portalContainer?: DialogPrimitive.Portal.Props["container"];
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);

  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogPrimitive.Trigger ref={trigger} type="button" aria-label={label ?? `Preview ${file.name}`} className={className}>
      {children}
    </DialogPrimitive.Trigger>
    <DialogContent portalContainer={portalContainer} finalFocus={trigger}
      className="max-h-[90dvh] max-w-4xl gap-0 overflow-hidden p-0">
      {open && <FilePreviewContent key={file.previewPath} file={file} />}
    </DialogContent>
  </Dialog>;
}

export function FilePreviewContent({ file, inPanel = false }: { file: PreviewFile; inPanel?: boolean }) {
  const [preview, setPreview] = useState<Preview>({ kind: "loading" });
  const path = file.previewPath;

  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void fetchFilePreview(path, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      if (result.kind !== "media") {
        setPreview(result);
        return;
      }
      const { bytes, type, sizeBytes } = result;
      if (isFilePreviewOfficeType(type)) {
        setPreview({ kind: "office", type, bytes, sizeBytes });
      } else if (type === "application/pdf") {
        setPreview(navigator.pdfViewerEnabled === false
          ? { kind: "pdf_unavailable", sizeBytes }
          : { kind: "media", type, url: pdfDataUrl(bytes), sizeBytes });
      } else {
        objectUrl = URL.createObjectURL(new Blob([bytes], { type }));
        setPreview({ kind: "media", type, url: objectUrl, sizeBytes });
      }
    }).catch(() => {
      if (!controller.signal.aborted) setPreview({ kind: "error" });
    });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [path]);

  const size = preview.sizeBytes ?? file.sizeBytes;
  const sizeLabel = size === undefined ? "Size unavailable" : fileSize(size);
  return <>
    <header className={`flex shrink-0 items-center gap-3 border-b border-border py-3 pl-4 ${inPanel ? "pr-4" : "pr-14"}`}>
      <div className="min-w-0 flex-1">
        {inPanel ? <>
          <h2 className="truncate font-medium" title={file.name}>{file.name}</h2>
          <p className="text-sm text-muted-foreground">{sizeLabel}</p>
        </> : <>
          <DialogTitle className="truncate" title={file.name}>{file.name}</DialogTitle>
          <DialogDescription>{sizeLabel}</DialogDescription>
        </>}
      </div>
      {file.downloadHref && <a href={file.downloadHref} download aria-label={`Download ${file.name}`}
        className="inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1.5 hover:bg-muted">
        <IconDownload size={16} aria-hidden /> Download
      </a>}
    </header>
    <div className="flex min-h-0 flex-1 flex-col overflow-auto p-4">
      {path ? <PreviewBody name={file.name} preview={preview} inPanel={inPanel} /> : <p>Preview unavailable. Use Download to save the file.</p>}
    </div>
  </>;
}

function PreviewBody({ name, preview, inPanel }: { name: string; preview: Preview; inPanel: boolean }) {
  switch (preview.kind) {
    case "loading": return <p role="status">Loading preview…</p>;
    case "error": return <p role="alert">Could not load the file preview.</p>;
    case "unsupported": return <p>This file type cannot be previewed.</p>;
    case "too_large": return <p>This file is too large to preview.</p>;
    case "pdf_unavailable": return <p>This browser does not have an inline PDF viewer.</p>;
    case "text": return <TextPreview name={name} preview={preview} />;
    case "office": return <Suspense fallback={<p role="status">Loading Office preview…</p>}>
      <OfficePreview type={preview.type} bytes={preview.bytes} />
    </Suspense>;
    case "media": {
      const { type, url } = preview;
      if (type === "application/pdf") {
        return <iframe title={`PDF preview of ${name}`} src={url} referrerPolicy="no-referrer" className={`w-full rounded-md border border-border ${inPanel ? "min-h-0 flex-1" : "h-[65dvh]"}`} />;
      }
      if (type.startsWith("image/")) return <img src={url} alt={name} className={`mx-auto max-w-full object-contain ${inPanel ? "min-h-0 flex-1" : "max-h-[70dvh]"} ${
        type === "image/svg+xml" ? "bg-[repeating-conic-gradient(#e5e5e5_0_25%,#fff_0_50%)] bg-[length:16px_16px]" : ""}`} />;
      if (type.startsWith("audio/")) return <audio src={url} aria-label={name} controls preload="metadata" className="w-full" />;
      return <video src={url} aria-label={name} controls playsInline preload="metadata" className={`mx-auto max-w-full ${inPanel ? "min-h-0 flex-1" : "max-h-[70dvh]"}`} />;
    }
  }
}

function TextPreview({ name, preview }: { name: string; preview: Extract<LoadedPreview, { kind: "text" }> }) {
  const { type, text, partial } = preview;
  const language = type === "text/plain" ? fileCodeLanguage(name) : undefined;
  const table = type === "text/csv" || type === "text/tab-separated-values"
    ? delimitedPreview(text, type === "text/csv" ? "," : "\t", partial) : undefined;

  return <>
    {(partial || table?.truncated) && <p role="status" className="mb-3 text-muted-foreground">File shown partly. Download to see the full file.</p>}
    {table ? (table.rows.length > 0 && <table aria-label="File contents" className="border-collapse text-left">
      <tbody>{table.rows.map((row, index) => <tr key={index}>
        {row.map((field, column) => <td key={column} className="min-w-16 border border-border px-2 py-1 align-top break-all whitespace-pre-wrap">{field}</td>)}
      </tr>)}</tbody>
    </table>) : type === "text/markdown" ? (
      <article className="break-words">
        <TextMessagePartProvider text={text}><MarkdownText smooth={false} images="link" /></TextMessagePartProvider>
      </article>
    ) : language ? <CodePreview name={name} text={text} language={language} partial={partial} />
      : <pre className="font-mono break-all whitespace-pre-wrap">{text}</pre>}
  </>;
}

// The browser viewer loads a fixed PDF MIME type in an opaque data origin. A Blob URL would
// carry the app's origin. Encode in bounded chunks, each a multiple of three bytes.
function pdfDataUrl(bytes: Uint8Array) {
  const chunks = ["data:application/pdf;base64,"];
  const chunkBytes = 24_576;
  for (let i = 0; i < bytes.length; i += chunkBytes) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(i, i + chunkBytes))));
  }
  return chunks.join("");
}
