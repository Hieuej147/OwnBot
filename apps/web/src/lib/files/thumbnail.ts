import { isFilePreviewOfficeType, type LibraryFile } from "@ownbot/contracts";
import { artifactPreviewPath } from "../chat/artifacts";
import { parseWordDocument, type WordBlock } from "./docx-preview";
import { parsePresentation } from "./pptx-preview";
import { delimitedPreview, fetchFilePreview } from "./preview";
import { parseWorkbook } from "./xlsx-preview";

/** What a library card shows of a file's content. */
export type FileThumbnail =
  | { kind: "image"; blob: Blob }
  | { kind: "page"; title: string; lines: string[] }
  | { kind: "table"; rows: string[][] }
  | { kind: "code"; lines: string[] }
  | { kind: "none" };

type Preview = Awaited<ReturnType<typeof fetchFilePreview>>;
type ThumbnailFile = Pick<LibraryFile, "name" | "mediaType" | "sizeBytes">;

// Cards fetch content only when they scroll into view; larger files keep their type icon.
export const THUMBNAIL_MAX_BYTES = 2 * 1024 * 1024;
const LINES = 8;
const ROWS = 7;
const COLUMNS = 4;
const NONE: FileThumbnail = { kind: "none" };

export function hasThumbnail(file: ThumbnailFile): boolean {
  return file.sizeBytes > 0 && file.sizeBytes <= THUMBNAIL_MAX_BYTES && file.mediaType !== "application/pdf"
    && !file.mediaType.startsWith("audio/") && !file.mediaType.startsWith("video/");
}

export async function loadFileThumbnail(file: ThumbnailFile & Pick<LibraryFile, "id">, signal: AbortSignal): Promise<FileThumbnail> {
  return thumbnailFromPreview(file, await fetchFilePreview(artifactPreviewPath(file.id), signal));
}

/** Turns a bounded file preview into a card thumbnail; anything it cannot read keeps the type icon. */
export function thumbnailFromPreview(file: Pick<LibraryFile, "name">, preview: Preview): FileThumbnail {
  try {
    if (preview.kind === "text") return textThumbnail(file.name, preview.type, preview.text, preview.partial);
    if (preview.kind !== "media") return NONE;
    if (preview.type.startsWith("image/")) return { kind: "image", blob: new Blob([preview.bytes], { type: preview.type }) };
    if (!isFilePreviewOfficeType(preview.type)) return NONE;
    if (preview.type.includes("wordprocessingml")) return wordThumbnail(parseWordDocument(preview.bytes).blocks);
    if (preview.type.includes("presentationml")) {
      const slide = parsePresentation(preview.bytes).slides[0];
      return slide ? page(slide.title, slide.frames) : NONE;
    }
    const sheet = parseWorkbook(preview.bytes).sheet(0);
    const rows = Array.from({ length: Math.min(sheet.rows, ROWS) }, (_, row) =>
      Array.from({ length: Math.min(sheet.columns, COLUMNS) }, (_, column) => sheet.cell(row, column)?.value ?? ""));
    return table(rows);
  } catch {
    return NONE;
  }
}

function textThumbnail(name: string, type: string, text: string, partial: boolean): FileThumbnail {
  const extension = name.split(".").pop()?.toLowerCase();
  if (type === "text/csv" || type === "text/tab-separated-values" || extension === "csv" || extension === "tsv") {
    const delimiter = type === "text/tab-separated-values" || extension === "tsv" ? "\t" : ",";
    return table(delimitedPreview(text.slice(0, 16_384), delimiter, partial).rows.slice(0, ROWS).map((row) => row.slice(0, COLUMNS)));
  }
  const lines = text.slice(0, 4_096).split(/\r?\n/);
  if (type === "text/markdown" || extension === "md" || extension === "markdown") {
    const words = lines.map(markdownText).filter(Boolean);
    const heading = lines.find((line) => /^#{1,6}\s/.test(line));
    const title = heading ? markdownText(heading) : "";
    return page(title, title ? words.filter((line) => line !== title) : words);
  }
  const shown = lines.slice(0, LINES * 2).map((line) => line.replace(/\t/g, "  ").slice(0, 120));
  while (shown.length && !shown[shown.length - 1]?.trim()) shown.pop();
  return shown.length ? { kind: "code", lines: shown.slice(0, LINES * 2) } : NONE;
}

function markdownText(line: string): string {
  return line.replace(/^\s{0,3}(#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s?)/, "").replace(/[*_`~]|!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\|?[\s:|-]+\|?$/, "").trim();
}

function wordThumbnail(blocks: WordBlock[]): FileThumbnail {
  const paragraphs: { text: string; heading: boolean }[] = [];
  const visit = (block: WordBlock) => {
    if (paragraphs.length > LINES) return;
    if (block.kind === "table") {
      for (const row of block.rows) {
        const text = row.map((cell) => cell.map(blockText).join(" ")).filter(Boolean).join(" · ");
        if (text) paragraphs.push({ text, heading: false });
      }
      return;
    }
    const text = blockText(block);
    if (text) paragraphs.push({ text, heading: block.heading !== undefined });
  };
  blocks.forEach(visit);
  const title = paragraphs.find(({ heading }) => heading) ?? paragraphs[0];
  return page(title?.text ?? "", paragraphs.filter((entry) => entry !== title).map(({ text }) => text));
}

function blockText(block: WordBlock): string {
  return block.kind === "paragraph"
    ? block.runs.map((run) => run.kind === "text" ? run.text : run.kind === "break" ? " " : "").join("").trim()
    : block.rows.map((row) => row.map((cell) => cell.map(blockText).join(" ")).join(" ")).join(" ").trim();
}

function page(title: string, lines: string[]): FileThumbnail {
  const shown = lines.map((line) => line.trim()).filter(Boolean).slice(0, LINES);
  return title || shown.length ? { kind: "page", title: title.trim(), lines: shown } : NONE;
}

function table(rows: string[][]): FileThumbnail {
  return rows.some((row) => row.some(Boolean)) ? { kind: "table", rows } : NONE;
}
