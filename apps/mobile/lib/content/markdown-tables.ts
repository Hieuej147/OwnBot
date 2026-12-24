import { tableRowOrder, type TableSort } from "@ownbot/client-core";

type SortTarget = { table: number; column: number };
const blockStart = /^(?: {4}|\t| {0,3}(?:>|<|#{1,6}\s|(?:[-+*]|\d+[.)])\s))/;
const fenceStart = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function cells(line: string): string[] {
  if (blockStart.test(line)) return [];
  const text = line.trim();
  const pipes = [...text.matchAll(/\\.|(\|)/g)].flatMap((match) => match[1] ? [match.index] : []);
  if (!pipes.length) return [];

  const fields = [];
  let start = 0;
  for (const pipe of pipes) {
    fields.push(text.slice(start, pipe).trim());
    start = pipe + 1;
  }
  fields.push(text.slice(start).trim());
  if (pipes[0] === 0) fields.shift();
  if (pipes.at(-1) === text.length - 1) fields.pop();
  return fields;
}

// The native renderer has no table slots. Keep the table in the original document
// and use its header links as local sort controls, so it retains its Markdown and scroll view.
export function mobileMarkdownTables(text: string, prefix: string, sorts: ReadonlyMap<number, TableSort>) {
  const targets = new Map<string, SortTarget>();
  if (!text.includes("|")) return { markdown: text, targets };
  const lines = text.split(/\r\n?|\n/);
  let fence: string | undefined;
  let table = 0;
  for (let index = 0; index < lines.length - 1; index++) {
    const line = lines[index]!;
    const marker = fenceStart.exec(line);
    if (fence) {
      if (marker && marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    const headers = cells(line);
    if (!headers.length) continue;
    const delimiter = cells(lines[index + 1]!);
    if (headers.length !== delimiter.length || !delimiter.every((cell) => /^:?-+:?$/.test(cell))) continue;

    const first = index + 2;
    const rows = [];
    let end = first;
    for (; end < lines.length; end++) {
      const values = cells(lines[end]!);
      if (!values.length) break;
      rows.push(values.slice(0, headers.length));
    }
    if (rows.length < 2) continue;

    const sort = sorts.get(table);
    lines[index] = "| " + headers.map((header, column) => {
      const target = `#${prefix}-${table}-${column}`;
      targets.set(target, { table, column });
      const mark = sort?.column !== column ? "↕" : sort.direction === "ascending" ? "↑" : "↓";
      // Leave formatted headers and any existing links intact.
      return /^[\p{L}\p{M}\p{N}\s.,%$€£¥₫-]+$/u.test(header)
        ? `[${header} ${mark}](${target})`
        : `${header} [${mark}](${target})`;
    }).join(" | ") + " |";
    if (sort) {
      const source = lines.slice(first, end);
      const data = rows.map((row) => {
        const [label = "", ...values] = row.map(plainCell);
        return { label, values };
      });
      const order = tableRowOrder(data, "", sort);
      order.forEach((row, position) => { lines[first + position] = source[row]!; });
    }
    table++;
    index = end - 1;
  }
  return { markdown: targets.size ? lines.join("\n") : text, targets };
}

// Protect the literal contents of code spans and backslash escapes before reading
// the common inline formatting used in a cell.
function plainCell(markdown: string) {
  const literals: string[] = [];
  const protect = (value: string) => `\0${literals.push(value) - 1}\0`;
  return markdown.replace(/(`+)(.+?)\1|\\([\\!"#$%&'()*+,\-./:;<=>?@[\]^_`{|}~])/g,
    (_, fence: string | undefined, code: string | undefined, escaped: string | undefined) =>
      protect(fence ? code!.replaceAll("\\|", "|") : escaped!))
    .replace(/!?\[([^\]]*)\](?:\((?:[^()]|\([^()]*\))*\)|\[[^\]]*\])/g, "$1")
    .replace(/(\*{1,3}|_{1,3}|~{1,2})(?=\S)(.*?\S)\1/g, "$2")
    .replace(/<((?:https?:\/\/|mailto:)[^ >]+)>/g, "$1")
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, entity: string) =>
      ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " })[entity] ?? "")
    .replace(/\0(\d+)\0/g, (_, index: string) => literals[Number(index)] ?? "");
}
