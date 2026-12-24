import { useEffect, useRef, useState, type ComponentType, type RefObject } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  IconCode, IconFile, IconFileTypeCsv, IconFileTypeDocx, IconFileTypeHtml, IconFileTypePdf, IconFileTypePpt, IconFileTypeTxt,
  IconFileTypeXls, IconFileTypeZip, IconJson, IconMarkdown, IconMovie, IconMusic, IconPhoto,
} from "@tabler/icons-react";
import type { LibraryFile } from "@ownbot/contracts";
import { fileKind } from "../../lib/files/library";
import { hasThumbnail, loadFileThumbnail, type FileThumbnail as Thumbnail } from "../../lib/files/thumbnail";
import { cn } from "../../lib/utils";

type ThumbnailFile = Pick<LibraryFile, "id" | "name" | "mediaType" | "sizeBytes">;
type Icon = ComponentType<{ className?: string; "aria-hidden"?: boolean }>;

const BY_EXTENSION: Readonly<Record<string, [Icon, string]>> = {
  doc: [IconFileTypeDocx, "text-sky-500"], docx: [IconFileTypeDocx, "text-sky-500"],
  xls: [IconFileTypeXls, "text-emerald-500"], xlsx: [IconFileTypeXls, "text-emerald-500"], xlsm: [IconFileTypeXls, "text-emerald-500"],
  csv: [IconFileTypeCsv, "text-emerald-500"], tsv: [IconFileTypeCsv, "text-emerald-500"],
  ppt: [IconFileTypePpt, "text-orange-500"], pptx: [IconFileTypePpt, "text-orange-500"],
  pdf: [IconFileTypePdf, "text-red-500"], md: [IconMarkdown, "text-indigo-400"], markdown: [IconMarkdown, "text-indigo-400"],
  json: [IconJson, "text-amber-500"], html: [IconFileTypeHtml, "text-orange-400"], htm: [IconFileTypeHtml, "text-orange-400"],
  zip: [IconFileTypeZip, "text-yellow-600"], txt: [IconFileTypeTxt, "text-muted-foreground"], log: [IconFileTypeTxt, "text-muted-foreground"],
};

/** The icon and colour for a file's type, from its name and then its media type. */
export function FileTypeIcon({ file, className }: { file: Pick<LibraryFile, "name" | "mediaType">; className?: string }) {
  const [Icon, colour] = typeIcon(file);
  return <Icon className={cn(colour, className)} aria-hidden />;
}

function typeIcon(file: Pick<LibraryFile, "name" | "mediaType">): [Icon, string] {
  const known = BY_EXTENSION[file.name.split(".").pop()?.toLowerCase() ?? ""];
  if (known) return known;
  switch (fileKind(file)) {
    case "images": return [IconPhoto, "text-pink-500"];
    case "media": return file.mediaType.startsWith("audio/") ? [IconMusic, "text-purple-500"] : [IconMovie, "text-purple-500"];
    case "code": return [IconCode, "text-violet-500"];
    default: return [IconFile, "text-muted-foreground"];
  }
}

/** A card-sized look at a file's content, loaded once the card is on screen; the type icon stands in until then. */
export function FileThumbnail({ file, compact = false }: { file: ThumbnailFile; compact?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const visible = useOnScreen(box);
  const wanted = hasThumbnail(file);
  const { data } = useQuery({
    queryKey: ["file-thumbnail", file.id],
    queryFn: ({ signal }) => loadFileThumbnail(file, signal),
    enabled: wanted && visible,
    // A file version never changes, so its thumbnail is good for the whole visit.
    staleTime: Infinity,
    gcTime: 10 * 60_000,
    retry: false,
  });
  return <div ref={box} data-testid="file-thumbnail" className="relative size-full overflow-hidden">
    {compact ? (data?.kind === "image" ? <ImageThumbnail blob={data.blob} file={file} compact /> : <FileTypeIcon file={file} className="size-full" />)
      : data && data.kind !== "none" ? <Content thumbnail={data} file={file} /> : <TypeCover file={file} />}
  </div>;
}

function TypeCover({ file }: { file: ThumbnailFile }) {
  const extension = file.name.includes(".") ? file.name.split(".").pop()?.toUpperCase() : undefined;
  return <div className="flex size-full flex-col items-center justify-center gap-1.5">
    <FileTypeIcon file={file} className="size-10" />
    {extension && extension.length <= 5 && <span className="text-[10px] font-semibold tracking-wide text-muted-foreground">{extension}</span>}
  </div>;
}

function Content({ thumbnail, file }: { thumbnail: Exclude<Thumbnail, { kind: "none" }>; file: ThumbnailFile }) {
  if (thumbnail.kind === "image") return <ImageThumbnail blob={thumbnail.blob} file={file} />;
  return <div className="absolute inset-x-3 top-3 bottom-0 overflow-hidden rounded-t-md bg-background px-2.5 pt-2 shadow-sm ring-1 ring-border">
    {thumbnail.kind === "page" && <>
      {thumbnail.title && <p className="mb-1 line-clamp-2 text-[10px] font-semibold leading-tight">{thumbnail.title}</p>}
      {thumbnail.lines.map((line, index) => <p key={index} className="line-clamp-2 text-[8px] leading-snug text-muted-foreground">{line}</p>)}
    </>}
    {thumbnail.kind === "code" && <pre className="text-[8px] leading-snug text-muted-foreground">{thumbnail.lines.join("\n")}</pre>}
    {thumbnail.kind === "table" && <table className="w-full table-fixed border-collapse text-[8px] leading-tight">
      <tbody>{thumbnail.rows.map((row, index) => <tr key={index} className={index === 0 ? "font-semibold" : "text-muted-foreground"}>
        {row.map((cell, column) => <td key={column} className="truncate border border-border px-1 py-0.5">{cell}</td>)}
      </tr>)}</tbody>
    </table>}
    <div className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-background" />
    <FileTypeIcon file={file} className="absolute right-1.5 bottom-1.5 size-4" />
  </div>;
}

function ImageThumbnail({ blob, file, compact = false }: { blob: Blob; file: ThumbnailFile; compact?: boolean }) {
  const [url, setUrl] = useState<string>();
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    const next = URL.createObjectURL(blob);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [blob]);
  if (broken) return compact ? <FileTypeIcon file={file} className="size-full" /> : <TypeCover file={file} />;
  // Drawings sit on a checkerboard so transparent and dark artwork stays readable on the dark card.
  const drawing = blob.type === "image/svg+xml";
  return url ? <img src={url} alt="" onError={() => setBroken(true)} className={cn("size-full", drawing
    ? "bg-[repeating-conic-gradient(#e5e5e5_0_25%,#fff_0_50%)] bg-[length:16px_16px] object-contain" : "object-cover",
  drawing && !compact && "p-2")} /> : null;
}

function useOnScreen(element: RefObject<HTMLElement | null>): boolean {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const node = element.current;
    if (!node || visible || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setVisible(true);
    }, { rootMargin: "200px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [element, visible]);
  return visible;
}
