export { fetchFilePreview } from "../../api/file-preview";

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Number((bytes / 1024).toFixed(1))} KiB`;
  return `${Number((bytes / (1024 * 1024)).toFixed(1))} MiB`;
}

const MAX_ROWS = 1000;
const MAX_COLUMNS = 100;

/** Parse a bounded CSV or TSV preview, including quotes, escaped quotes and multiline fields. */
export function delimitedPreview(text: string, delimiter: "," | "\t", partial: boolean) {
  const rows: string[][] = [];
  let row: string[] = [];
  let truncated = partial;
  let quoted = false;
  let field = "";
  let start = 0;

  function addField(end: number) {
    if (row.length < MAX_COLUMNS) row.push(field + text.slice(start, end));
    else truncated = true;
    field = "";
  }

  for (let i = 0; i < text.length; i++) {
    if (rows.length === MAX_ROWS) return { rows, truncated: true };
    const char = text[i];
    if (char === '"' && (quoted || (i === start && !field))) {
      if (quoted && text[i + 1] === '"') {
        field += text.slice(start, i + 1);
        i++;
      } else {
        field += text.slice(start, i);
        quoted = !quoted;
      }
      start = i + 1;
    } else if (!quoted && (char === delimiter || char === "\n" || char === "\r")) {
      addField(i);
      if (char !== delimiter) {
        rows.push(row);
        row = [];
        if (char === "\r" && text[i + 1] === "\n") i++;
      }
      start = i + 1;
    }
  }

  if (!partial && (row.length || field || start < text.length || quoted || text.endsWith('"'))) {
    addField(text.length);
    rows.push(row);
  }
  return { rows, truncated };
}
