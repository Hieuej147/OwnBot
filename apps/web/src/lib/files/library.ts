import type { LibraryFile } from "@ownbot/contracts";

export const FILE_KINDS = ["documents", "sheets", "slides", "images", "media", "code", "other"] as const;
export type FileKind = (typeof FILE_KINDS)[number];
export const FILE_KIND_LABELS: Readonly<Record<FileKind, string>> = {
  documents: "Documents", sheets: "Sheets", slides: "Slides", images: "Images", media: "Audio and video", code: "Code", other: "Other",
};

const CODE_EXTENSIONS = new Set([
  "c", "cc", "cpp", "cs", "css", "go", "h", "hpp", "java", "js", "jsx", "kt", "lua", "php", "py", "rb", "rs", "scss", "sh",
  "sql", "swift", "toml", "ts", "tsx", "xml", "yaml", "yml",
]);
const BY_TYPE: Readonly<Partial<Record<LibraryFile["mediaType"], FileKind>>> = {
  "application/pdf": "documents", "text/markdown": "documents",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "documents",
  "text/csv": "sheets", "application/vnd.ms-excel": "sheets",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "sheets",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "slides",
  "application/json": "code", "text/html": "code",
};

/** The library filter a file belongs to. Plain text counts as code when its name says so. */
export function fileKind({ name, mediaType }: Pick<LibraryFile, "name" | "mediaType">): FileKind {
  if (mediaType.startsWith("image/")) return "images";
  if (mediaType.startsWith("audio/") || mediaType.startsWith("video/")) return "media";
  if (mediaType === "text/plain") return CODE_EXTENSIONS.has(name.split(".").pop()?.toLowerCase() ?? "") ? "code" : "documents";
  return BY_TYPE[mediaType] ?? "other";
}

/** Whether a file matches the search text, ignoring case and accents, so "bao cao" finds "Báo cáo". */
export function matchesFileSearch(file: Pick<LibraryFile, "name">, query: string): boolean {
  const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/g, "d").replace(/Đ/g, "D").toLowerCase();
  const words = fold(query).split(/\s+/).filter(Boolean);
  const name = fold(file.name);
  return words.every((word) => name.includes(word));
}
