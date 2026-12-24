import { FILE_PREVIEW_OFFICE_TYPES, type FilePreviewOfficeType } from "@ownbot/contracts";
import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { parseWordDocument, type WordBlock } from "../../lib/files/docx-preview";
import { OfficePreviewTooLarge, officeImageBlob, type OfficeImage } from "../../lib/files/office-archive";
import { parsePresentation } from "../../lib/files/pptx-preview";
import { columnLabel, parseWorkbook } from "../../lib/files/xlsx-preview";

function loadPreview<T>(parse: () => T) {
  try {
    return { data: parse(), error: undefined };
  } catch (error) {
    return { data: undefined, error: error instanceof OfficePreviewTooLarge ? error.message : "Could not read this Office file." };
  }
}

export default function OfficePreview({ type, bytes }: { type: FilePreviewOfficeType; bytes: Uint8Array }) {
  const preview = useMemo(() => loadPreview(() => {
    switch (type) {
      case FILE_PREVIEW_OFFICE_TYPES.docx: return { kind: "word", ...parseWordDocument(bytes) } as const;
      case FILE_PREVIEW_OFFICE_TYPES.pptx: return { kind: "slides", ...parsePresentation(bytes) } as const;
      default: return { kind: "workbook", ...parseWorkbook(bytes) } as const;
    }
  }), [type, bytes]);
  if (!preview.data) return <p role="alert">{preview.error}</p>;
  switch (preview.data.kind) {
    case "word": return <WordPage blocks={preview.data.blocks} files={preview.data.files} />;
    case "slides": return <Slides deck={preview.data} />;
    case "workbook": return <Workbook book={preview.data} />;
  }
}

function Workbook({ book }: { book: ReturnType<typeof parseWorkbook> }) {
  const [active, setActive] = useState(0);
  const preview = useMemo(() => loadPreview(() => book.sheet(active)), [book, active]);
  const name = book.sheets[active]?.name ?? "Sheet";
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-md border border-border">
    {preview.data ? <SheetGrid key={active} name={name} sheet={preview.data} /> : <p role="alert" className="p-3">{preview.error}</p>}
    <div role="group" aria-label="Workbook sheets" className="flex shrink-0 gap-1 overflow-auto border-t border-border bg-muted p-1">
      {book.sheets.map(({ name }, index) => <button key={index} type="button" aria-pressed={active === index}
        onClick={() => setActive(index)} className="shrink-0 rounded px-3 py-1 text-sm hover:bg-background/70 aria-pressed:bg-background aria-pressed:font-semibold">{name}</button>)}
    </div>
  </div>;
}

const sheetMoves: Readonly<Record<string, readonly [number, number]>> = {
  ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1],
};

function SheetGrid({ name, sheet }: { name: string; sheet: ReturnType<ReturnType<typeof parseWorkbook>["sheet"]> }) {
  const [selected, setSelected] = useState({ row: 0, column: 0 });
  const grid = useRef<HTMLTableElement>(null);
  const value = sheet.cell(selected.row, selected.column);
  const label = `${columnLabel(selected.column)}${selected.row + 1}`;
  const columns = Array.from({ length: sheet.columns }, (_, index) => columnLabel(index));

  function move(event: KeyboardEvent<HTMLButtonElement>, row: number, column: number) {
    const delta = Object.hasOwn(sheetMoves, event.key) ? sheetMoves[event.key] : undefined;
    if (!delta) return;
    event.preventDefault();
    const [rowDelta, columnDelta] = delta;
    do {
      row += rowDelta;
      column += columnDelta;
    } while (row >= 0 && row < sheet.rows && column >= 0 && column < sheet.columns && sheet.cell(row, column)?.covered);
    grid.current?.querySelector<HTMLButtonElement>(`[data-cell="${row}:${column}"]`)?.focus();
  }

  return <>
    <div className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/50 px-3 py-2 font-mono text-sm">
      <span className="min-w-10">{label}</span>
      <input aria-label="Formula bar" readOnly value={value?.formula ? `=${value.formula}` : value?.value ?? ""}
        className="w-full min-w-0 rounded border border-border bg-background px-2 py-0.5" />
    </div>
    {sheet.truncated && <p role="status" className="border-b border-border px-3 py-1 text-sm text-muted-foreground">Sheet truncated for preview.</p>}
    <div className="min-h-0 flex-1 overflow-auto">
      <table ref={grid} aria-label={name} className="min-w-full border-separate border-spacing-0 text-sm">
        <thead><tr>
          <td className="sticky top-0 left-0 z-30 border-r border-b border-border bg-muted" />
          {columns.map((letter) => <th key={letter} scope="col" className="sticky top-0 z-20 min-w-24 border-r border-b border-border bg-muted px-2 py-1 font-medium">{letter}</th>)}
        </tr></thead>
        <tbody>{Array.from({ length: sheet.rows }, (_, row) => <tr key={row}>
          <th scope="row" className="sticky left-0 z-10 min-w-10 border-r border-b border-border bg-muted px-2 text-center font-medium">{row + 1}</th>
          {columns.map((letter, column) => {
            const cell = sheet.cell(row, column);
            if (cell?.covered) return null;
            const active = selected.row === row && selected.column === column;
            return <td key={letter} rowSpan={cell?.rowSpan} colSpan={cell?.colSpan} className="relative border-r border-b border-border bg-background p-0">
              <button type="button" data-cell={`${row}:${column}`} aria-label={`${letter}${row + 1}${cell?.value ? ` ${cell.value}` : ""}`}
                aria-pressed={active} tabIndex={active ? 0 : -1} onFocus={() => setSelected({ row, column })}
                onClick={() => setSelected({ row, column })} onKeyDown={(event) => move(event, row, column)}
                className="block min-h-7 w-full max-w-72 truncate px-2 py-0.5 text-left outline-offset-[-2px] hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring aria-pressed:bg-accent">{cell?.value}</button>
            </td>;
          })}
        </tr>)}</tbody>
      </table>
    </div>
  </>;
}

type OfficeFiles = ReadonlyMap<string, Uint8Array>;
type ImageUrls = ReadonlyMap<string, string>;

function useOfficeImageUrls(files: OfficeFiles): ImageUrls | undefined {
  const [loaded, setLoaded] = useState<{ files: OfficeFiles; urls: ImageUrls }>();
  useEffect(() => {
    const urls = new Map<string, string>();
    for (const [path, bytes] of files) {
      const blob = officeImageBlob(bytes);
      if (blob) urls.set(path, URL.createObjectURL(blob));
    }
    setLoaded({ files, urls });
    return () => { for (const url of urls.values()) URL.revokeObjectURL(url); };
  }, [files]);
  return loaded?.files === files ? loaded.urls : undefined;
}

function EmbeddedImage({ image, urls }: { image: OfficeImage; urls?: ImageUrls }) {
  const url = urls?.get(image.path);
  return url ? <img src={url} alt={image.alt} loading="lazy" className="my-2 max-h-96 max-w-full object-contain" /> : null;
}

function paragraphContent(paragraph: Extract<WordBlock, { kind: "paragraph" }>, urls: ImageUrls | undefined) {
  return paragraph.runs.map((run, index) => {
    if (run.kind === "break") return <br key={index} />;
    if (run.kind === "image") return <EmbeddedImage key={index} image={run.image} urls={urls} />;
    let content: ReactNode = run.text;
    if (run.bold) content = <strong>{content}</strong>;
    if (run.italic) content = <em>{content}</em>;
    if (run.underline) content = <u>{content}</u>;
    return <Fragment key={index}>{content}</Fragment>;
  });
}

const wordHeadings = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;

function WordBlocks({ blocks, urls }: { blocks: WordBlock[]; urls?: ImageUrls }) {
  const nodes: ReactNode[] = [];
  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index]!;
    if (block.kind === "table") {
      nodes.push(<table key={index} className="mb-4 w-full border-collapse"><tbody>{block.rows.map((row, rowIndex) => <tr key={rowIndex}>
        {row.map((cell, column) => <td key={column} className="border border-slate-300 px-2 py-1 align-top"><WordBlocks blocks={cell} urls={urls} /></td>)}
      </tr>)}</tbody></table>);
    } else if (block.list) {
      const start = index;
      const { id, ordered, level } = block.list;
      const List = ordered ? "ol" : "ul";
      const items = [<li key={index}>{paragraphContent(block, urls)}</li>];
      while (index + 1 < blocks.length) {
        const next = blocks[index + 1]!;
        if (next.kind !== "paragraph" || next.list?.id !== id || next.list.level !== level || next.list.ordered !== ordered) break;
        items.push(<li key={++index}>{paragraphContent(next, urls)}</li>);
      }
      nodes.push(<List key={start} className={`mb-4 pl-6 ${ordered ? "list-decimal" : "list-disc"}`}
        style={{ marginInlineStart: `${level * 1.25}rem` }}>{items}</List>);
    } else {
      const Heading = block.heading ? wordHeadings[block.heading - 1] : undefined;
      const content = paragraphContent(block, urls);
      nodes.push(Heading ? <Heading key={index} className="mt-5 mb-2 font-bold" style={{ fontSize: `${Math.max(1.1, 2.25 - block.heading! * 0.22)}rem` }}>{content}</Heading>
        : <p key={index} className="mb-4 min-h-lh">{content}</p>);
    }
  }
  return nodes;
}

function WordPage({ blocks, files }: { blocks: WordBlock[]; files: OfficeFiles }) {
  const [zoom, setZoom] = useState(100);
  const urls = useOfficeImageUrls(files);
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-md border border-border bg-muted">
    <label className="flex shrink-0 items-center gap-2 border-b border-border bg-background px-3 py-2 text-sm">
      Zoom <input type="range" min="50" max="200" step="10" value={zoom}
        onChange={(event) => setZoom(event.currentTarget.valueAsNumber)} aria-valuetext={`${zoom}%`} />
      <output>{zoom}%</output>
    </label>
    <div className="min-h-0 flex-1 overflow-auto p-3 sm:p-5">
      <article style={{ zoom: zoom / 100 }} aria-label="Document page"
        className="mx-auto min-h-[65rem] w-[48rem] bg-white px-16 py-14 font-serif leading-relaxed break-words whitespace-pre-wrap text-slate-900 shadow-sm">
        <WordBlocks blocks={blocks} urls={urls} />
      </article>
    </div>
  </div>;
}

function Slides({ deck }: { deck: ReturnType<typeof parsePresentation> }) {
  const urls = useOfficeImageUrls(deck.files);
  return <div className="space-y-3">
    <p className="text-sm text-muted-foreground">{deck.slides.length} {deck.slides.length === 1 ? "slide" : "slides"}</p>
    {deck.slides.map((slide, index) => <section key={index} className="space-y-3 rounded-md border border-border bg-card p-4 break-words text-card-foreground">
      <h3 className="text-base font-semibold">{slide.title || `Slide ${index + 1}`}</h3>
      {slide.frames.map((text, frame) => <p className="whitespace-pre-wrap" key={frame}>{text}</p>)}
      {slide.images.map((image, index) => <EmbeddedImage key={index} image={image} urls={urls} />)}
    </section>)}
  </div>;
}
