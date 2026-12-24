import { child, elements, officeRelationships, officeXml, openOfficeArchive, relationshipId, relationshipPath, requireOfficeXml } from "./office-archive";

const MAX_ROWS = 200;
const MAX_COLUMNS = 40;
const WORKBOOK = "xl/workbook.xml";

export function columnLabel(index: number): string {
  let label = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    label = String.fromCharCode(65 + (n - 1) % 26) + label;
  }
  return label;
}

function coordinate(reference: string | null) {
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(reference ?? "");
  if (!match) return;
  const column = Array.from(match[1]!).reduce((index, letter) => index * 26 + letter.charCodeAt(0) - 64, 0) - 1;
  return { row: Number(match[2]) - 1, column };
}

function richText(node: Element | undefined): string {
  return elements(node).map((part) => {
    if (part.localName === "t") return part.textContent ?? "";
    if (part.localName === "r") return child(part, "t")?.textContent ?? "";
    return "";
  }).join("");
}

const numberPatterns: Readonly<Record<number, string>> = {
  1: "0", 2: "0.00", 3: "#,##0", 4: "#,##0.00", 9: "0%", 10: "0.00%",
  37: "#,##0", 38: "#,##0", 39: "#,##0.00", 40: "#,##0.00",
};
const shortMonthName = new Intl.DateTimeFormat("en-US", { month: "short", timeZone: "UTC" });
const numberFormatters = new Map<string, Intl.NumberFormat>();

function dateFormat(value: number, id: number, date1904: boolean): string | undefined {
  const day = Math.floor(value);
  const date = new Date(Date.UTC(date1904 ? 1904 : 1899, date1904 ? 0 : 11, date1904 ? 1 : 31)
    + (day - (!date1904 && day >= 60 ? 1 : 0)) * 86_400_000);
  if (Number.isNaN(date.getTime())) return;
  const two = (number: number) => String(number).padStart(2, "0");
  const leapDay = !date1904 && day === 60;
  const month = date.getUTCMonth() + 1;
  const dayOfMonth = leapDay ? 29 : date.getUTCDate();
  const year = date.getUTCFullYear();
  const shortMonth = shortMonthName.format(date);
  const clockSeconds = Math.floor((value - day) * 86_400 + 1e-6);
  const hour = Math.floor(clockSeconds / 3_600);
  const minute = Math.floor(clockSeconds / 60) % 60;
  const second = clockSeconds % 60;
  const time = `${hour}:${two(minute)}`;
  const amPm = `${hour % 12 || 12}:${two(minute)}${id === 19 ? `:${two(second)}` : ""} ${hour < 12 ? "AM" : "PM"}`;
  const shortDate = `${month}/${dayOfMonth}/${two(year % 100)}`;
  switch (id) {
    case 15: return `${dayOfMonth}-${shortMonth}-${two(year % 100)}`;
    case 16: return `${dayOfMonth}-${shortMonth}`;
    case 17: return `${shortMonth}-${two(year % 100)}`;
    case 18: case 19: return amPm;
    case 20: return time;
    case 21: return `${time}:${two(second)}`;
    case 22: return `${shortDate} ${time}`;
    case 45: return `${two(minute)}:${two(second)}`;
    case 46: return `${Math.floor(value * 24)}:${two(minute)}:${two(second)}`;
    case 47: return `${two(minute)}:${two(second)}.${Math.floor((value - day) * 864_000) % 10}`;
    default: return shortDate;
  }
}

/** Splits the serial of a date into calendar parts; undefined when it falls outside the JS date range. */
function dateParts(value: number, date1904: boolean) {
  const day = Math.floor(value);
  const date = new Date(Date.UTC(date1904 ? 1904 : 1899, date1904 ? 0 : 11, date1904 ? 1 : 31)
    + (day - (!date1904 && day >= 60 ? 1 : 0)) * 86_400_000);
  if (Number.isNaN(date.getTime())) return;
  const seconds = Math.round((value - day) * 86_400);
  return { date, leapDay: !date1904 && day === 60, hour: Math.floor(seconds / 3_600), minute: Math.floor(seconds / 60) % 60, second: seconds % 60 };
}

const longMonthName = new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" });
const shortDayName = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "UTC" });
const longDayName = new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: "UTC" });
const DATE_TOKEN = /"[^"]*"|\\.|\[[^\]]*\]|am\/pm|a\/p|y+|m+|d+|h+|s+|./gi;

/** Formats a serial with a custom date code such as dd/mm/yyyy; undefined when the code is not a date. */
function customDate(value: number, code: string, date1904: boolean): string | undefined {
  const section = code.split(";", 1)[0] ?? "";
  const tokens = section.match(DATE_TOKEN) ?? [];
  if (!tokens.some((token) => /^[ymdhs]/i.test(token))) return;
  const parts = dateParts(value, date1904);
  if (!parts) return;
  const { date, leapDay, minute, second } = parts;
  const twelveHour = tokens.some((token) => /^a/i.test(token) && token.includes("/"));
  const hour = twelveHour ? parts.hour % 12 || 12 : parts.hour;
  const two = (number: number) => String(number).padStart(2, "0");
  const month = date.getUTCMonth() + 1;
  const dayOfMonth = leapDay ? 29 : date.getUTCDate();
  // "m" means minutes right after an hour or right before seconds.
  const isMinute = (index: number) => {
    const previous = tokens.slice(0, index).reverse().find((token) => /^[ymdhs]/i.test(token));
    const next = tokens.slice(index + 1).find((token) => /^[ymdhs]/i.test(token));
    return /^h/i.test(previous ?? "") || /^s/i.test(next ?? "");
  };
  return tokens.map((token, index) => {
    const lower = token.toLowerCase();
    if (token.startsWith('"')) return token.slice(1, -1);
    if (token.startsWith("\\")) return token.slice(1);
    if (/^\[h+\]$/i.test(token)) return String(Math.floor(value * 24));
    if (token.startsWith("[")) return "";
    if (lower === "am/pm") return parts.hour < 12 ? "AM" : "PM";
    if (lower === "a/p") return parts.hour < 12 ? "A" : "P";
    if (lower.startsWith("y")) return lower.length <= 2 ? two(date.getUTCFullYear() % 100) : String(date.getUTCFullYear());
    if (lower.startsWith("d")) {
      if (lower.length >= 4) return longDayName.format(date);
      if (lower.length === 3) return shortDayName.format(date);
      return lower.length === 2 ? two(dayOfMonth) : String(dayOfMonth);
    }
    if (lower.startsWith("h")) return lower.length >= 2 ? two(hour) : String(hour);
    if (lower.startsWith("s")) return lower.length >= 2 ? two(second) : String(second);
    if (lower.startsWith("m")) {
      if (lower.length <= 2 && isMinute(index)) return lower.length === 2 ? two(minute) : String(minute);
      if (lower.length >= 4) return longMonthName.format(date);
      if (lower.length === 3) return shortMonthName.format(date);
      return lower.length === 2 ? two(month) : String(month);
    }
    return token;
  }).join("");
}

function formattedNumber(raw: string, id: number, custom?: string, date1904 = false): string {
  const number = Number(raw);
  if (!raw || !Number.isFinite(number)) return raw;
  if ((id >= 14 && id <= 22) || (id >= 27 && id <= 36) || (id >= 45 && id <= 47) || (id >= 50 && id <= 58)) {
    return dateFormat(number, id, date1904) ?? raw;
  }
  const customDated = custom === undefined ? undefined : customDate(number, custom, date1904);
  if (customDated !== undefined) return customDated;
  const pattern = custom?.split(";", 1)[0] ?? numberPatterns[id];
  const match = /^(0|#,##0)(?:\.(0{1,10}))?(%)?$/.exec(pattern ?? "");
  if (!match) return raw;
  const decimals = match[2]?.length ?? 0;
  let formatter = numberFormatters.get(match[0]);
  if (!formatter) {
    formatter = new Intl.NumberFormat("en-US", {
      style: match[3] ? "percent" : "decimal", useGrouping: match[1] === "#,##0",
      minimumFractionDigits: decimals, maximumFractionDigits: decimals,
    });
    numberFormatters.set(match[0], formatter);
  }
  return formatter.format(number);
}

interface Cell {
  value: string;
  formula?: string;
  rowSpan?: number;
  colSpan?: number;
  covered?: boolean;
}

function readSheet(root: Element, readCell: (element: Element) => Cell) {
  const cells = new Map<number, Cell>();
  let rows = 1;
  let columns = 1;
  let truncated = false;
  const include = (row: number, column: number) => {
    if (row >= MAX_ROWS || column >= MAX_COLUMNS) {
      truncated = true;
      return false;
    }
    if (!Number.isInteger(row) || !Number.isInteger(column) || row < 0 || column < 0) return false;
    rows = Math.max(rows, row + 1);
    columns = Math.max(columns, column + 1);
    return true;
  };
  let nextRow = 0;
  for (const element of elements(child(root, "sheetData"), "row")) {
    const row = Number(element.getAttribute("r") ?? nextRow + 1) - 1;
    nextRow = row + 1;
    let nextColumn = 0;
    for (const cell of elements(element, "c")) {
      const location = coordinate(cell.getAttribute("r")) ?? { row, column: nextColumn };
      nextColumn = location.column + 1;
      if (include(location.row, location.column)) cells.set(location.row * MAX_COLUMNS + location.column, readCell(cell));
    }
  }
  for (const merge of elements(child(root, "mergeCells"), "mergeCell")) {
    const [start, end] = (merge.getAttribute("ref") ?? "").split(":");
    const first = coordinate(start ?? null);
    const last = coordinate(end ?? null);
    if (!first || !last || last.row < first.row || last.column < first.column) continue;
    if (last.row >= MAX_ROWS || last.column >= MAX_COLUMNS) truncated = true;
    if (!include(first.row, first.column)) continue;
    const anchor = first.row * MAX_COLUMNS + first.column;
    if (cells.get(anchor)?.covered || cells.get(anchor)?.rowSpan) continue;
    const bottom = Math.min(last.row, MAX_ROWS - 1);
    const right = Math.min(last.column, MAX_COLUMNS - 1);
    const region: number[] = [];
    for (let row = first.row; row <= bottom; row++) {
      for (let column = first.column; column <= right; column++) region.push(row * MAX_COLUMNS + column);
    }
    if (region.some((key) => cells.get(key)?.covered || cells.get(key)?.rowSpan)) continue;
    include(bottom, right);
    cells.set(anchor, { ...(cells.get(anchor) ?? { value: "" }), rowSpan: bottom - first.row + 1, colSpan: right - first.column + 1 });
    for (const key of region.slice(1)) cells.set(key, { value: "", covered: true });
  }
  return { rows, columns, truncated, cell: (row: number, column: number) => cells.get(row * MAX_COLUMNS + column) };
}

export function parseWorkbook(bytes: Uint8Array) {
  const archive = openOfficeArchive(bytes);
  archive.read([WORKBOOK, relationshipPath(WORKBOOK), "xl/styles.xml", "xl/sharedStrings.xml"]);
  const root = requireOfficeXml(archive, WORKBOOK, "workbook");
  const relations = officeRelationships(archive, WORKBOOK);
  const sheets = elements(child(root, "sheets"), "sheet").flatMap((sheet) => {
    const path = relations.get(relationshipId(sheet) ?? "");
    return path?.startsWith("xl/") && path.endsWith(".xml") ? [{ name: sheet.getAttribute("name") || "Sheet", path }] : [];
  });
  if (!sheets.length) throw new Error("Missing workbook sheets");
  archive.read(sheets.map(({ path }) => path));

  const strings = elements(officeXml(archive, "xl/sharedStrings.xml", "sst"), "si").map(richText);
  const styles = officeXml(archive, "xl/styles.xml", "styleSheet");
  const formats = elements(child(styles, "cellXfs"), "xf").map((style) => Number(style.getAttribute("numFmtId")));
  const patterns = new Map(elements(child(styles, "numFmts"), "numFmt").map((format) =>
    [Number(format.getAttribute("numFmtId")), format.getAttribute("formatCode") ?? ""]));
  const date1904 = /^(1|true)$/.test(child(root, "workbookPr")?.getAttribute("date1904") ?? "");

  function readCell(element: Element): Cell {
    const raw = child(element, "v")?.textContent ?? "";
    const formula = child(element, "f")?.textContent || undefined;
    const format = formats[Number(element.getAttribute("s"))] ?? 0;
    switch (element.getAttribute("t")) {
      case "s": return { value: raw ? strings[Number(raw)] ?? "" : "", formula };
      case "inlineStr": return { value: richText(child(element, "is")), formula };
      case "b": return { value: raw === "1" || raw === "true" ? "TRUE" : raw === "0" || raw === "false" ? "FALSE" : raw, formula };
      case null: case "n": return { value: formattedNumber(raw, format, patterns.get(format), date1904), formula };
      default: return { value: raw, formula };
    }
  }

  return {
    sheets,
    sheet(index: number) {
      const path = sheets[index]?.path;
      if (!path) throw new Error("Missing workbook sheet");
      return readSheet(requireOfficeXml(archive, path, "worksheet"), readCell);
    },
  };
}
